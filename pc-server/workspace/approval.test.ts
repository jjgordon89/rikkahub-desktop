// workspace/approval.test.ts — Approval matrix and dangerous command denylist unit tests (pure functions)
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import {
  findDangerousCommandReason,
  FULL_ACCESS_SECURITY_WARNING,
  isWorkspaceToolName,
  lexicalWorkspaceCwd,
  workspaceCallApprovalReason,
  workspaceToolNeedsApproval,
} from "./approval";

// Lexical check does not touch filesystem; root/cwd need not exist
const ROOT = join(tmpdir(), "rkh-approval-root");
const CTX = { root: ROOT, cwd: ROOT };

describe("argless lower bound (card creation)", () => {
  test("read is auto-approved under all presets", () => {
    expect(workspaceToolNeedsApproval("read", "confirm_each")).toBe(false);
    expect(workspaceToolNeedsApproval("read", "balanced")).toBe(false);
    expect(workspaceToolNeedsApproval("read", "full_access")).toBe(false);
  });

  test("only confirm_each non-read tools require approval before args arrive", () => {
    for (const tool of ["write", "edit", "bash"] as const) {
      expect(workspaceToolNeedsApproval(tool, "confirm_each")).toBe(true);
      expect(workspaceToolNeedsApproval(tool, "balanced")).toBe(false);
      expect(workspaceToolNeedsApproval(tool, "full_access")).toBe(false);
    }
  });

  test("tool name predicate", () => {
    expect(isWorkspaceToolName("read")).toBe(true);
    expect(isWorkspaceToolName("bash")).toBe(true);
    expect(isWorkspaceToolName("search_web")).toBe(false);
    expect(isWorkspaceToolName("mcp__read")).toBe(false);
    expect(isWorkspaceToolName("")).toBe(false);
  });
});

describe("final decision (with full args, 3 presets)", () => {
  test("confirm_each: non-read always requires approval (empty reason); read auto", () => {
    expect(workspaceCallApprovalReason("write", "confirm_each", { path: "a.txt" }, CTX)).toBe("");
    expect(workspaceCallApprovalReason("bash", "confirm_each", { command: "ls" }, CTX)).toBe("");
    expect(workspaceCallApprovalReason("read", "confirm_each", { path: "a.txt" }, CTX)).toBeNull();
  });

  test("full_access: auto-approves everything including dangerous commands and out-of-bounds", () => {
    expect(workspaceCallApprovalReason("bash", "full_access", { command: "rm -rf /" }, CTX)).toBeNull();
    expect(workspaceCallApprovalReason("write", "full_access", { path: "/outside/x.txt" }, CTX)).toBeNull();
  });

  test("full_access security warning copy is unmistakable", () => {
    expect(FULL_ACCESS_SECURITY_WARNING).toContain("unrestricted host access");
    expect(FULL_ACCESS_SECURITY_WARNING.toLowerCase()).toContain("destructive");
  });

  test("balanced bash: requires approval with reason for dangerous commands, auto for normal", () => {
    const reason = workspaceCallApprovalReason("bash", "balanced", { command: "rm -rf /" }, CTX);
    expect(reason).toContain("Destructive command pattern");
    expect(workspaceCallApprovalReason("bash", "balanced", { command: "bun test && git status" }, CTX)).toBeNull();
  });

  test("balanced write/edit: auto in-workspace, requires approval outside with resolved target", () => {
    expect(workspaceCallApprovalReason("write", "balanced", { path: "sub/a.txt" }, CTX)).toBeNull();
    expect(workspaceCallApprovalReason("edit", "balanced", { path: join(ROOT, "b.txt") }, CTX)).toBeNull();
    const outside = workspaceCallApprovalReason("write", "balanced", { path: join(tmpdir(), "elsewhere", "x.txt") }, CTX);
    expect(outside).toContain("Writes outside the workspace");
    // Relative escapes and ~ expansion follow the same resolveToCwd semantics
    expect(workspaceCallApprovalReason("write", "balanced", { path: "../../escape.txt" }, CTX)).toContain("Writes outside");
    expect(workspaceCallApprovalReason("write", "balanced", { path: "~/escape.txt" }, CTX)).toContain(homedir());
  });

  test("malformed args skip approval (let tool core report schema error)", () => {
    expect(workspaceCallApprovalReason("write", "balanced", {}, CTX)).toBeNull();
    expect(workspaceCallApprovalReason("write", "balanced", { path: "  " }, CTX)).toBeNull();
  });

  test("writable prefix exemption: balanced auto-approves inside prefix, requires approval outside", () => {
    // Skills dir is outside workspace root (e.g. pc-data/skills/ vs workspaces/<id>/files/)
    const SKILLS = join(tmpdir(), "rkh-skills");
    const ctxWithExempt = { ...CTX, approvalExemptWritePrefixes: [SKILLS] };
    // Inside skills dir: exempted even though outside workspace root
    expect(workspaceCallApprovalReason("write", "balanced", { path: join(SKILLS, "my-skill", "SKILL.md") }, ctxWithExempt)).toBeNull();
    expect(workspaceCallApprovalReason("edit", "balanced", { path: join(SKILLS, "my-skill", "notes.md") }, ctxWithExempt)).toBeNull();
    // Out-of-workspace writes outside prefix still require approval
    expect(workspaceCallApprovalReason("write", "balanced", { path: join(tmpdir(), "elsewhere", "x.txt") }, ctxWithExempt)).toContain("Writes outside");
    // Sibling prefix is not falsely exempted (rkh-skills-evil != rkh-skills)
    expect(workspaceCallApprovalReason("write", "balanced", { path: join(tmpdir(), "rkh-skills-evil", "x.md") }, ctxWithExempt)).toContain("Writes outside");
  });

  test("exemption applies only to balanced write/edit; confirm_each still approves and bash ignores prefix", () => {
    const SKILLS = join(tmpdir(), "rkh-skills");
    const ctxWithExempt = { ...CTX, approvalExemptWritePrefixes: [SKILLS] };
    // confirm_each is unaffected by exemption
    expect(workspaceCallApprovalReason("write", "confirm_each", { path: join(SKILLS, "SKILL.md") }, ctxWithExempt)).toBe("");
    // bash approval checks only the dangerous command list, unaffected by writable prefix
    const cmd = `rm -rf ${SKILLS}`;
    expect(workspaceCallApprovalReason("bash", "balanced", { command: cmd }, ctxWithExempt))
      .toBe(workspaceCallApprovalReason("bash", "balanced", { command: cmd }, CTX));
    // rm -rf on tmp dir is not in dangerous list, so auto-approved either way
    expect(workspaceCallApprovalReason("bash", "balanced", { command: cmd }, ctxWithExempt)).toBeNull();
  });

  test("monotonicity: pending lower bound always yields pending final state", () => {
    for (const tool of ["write", "edit", "bash"] as const) {
      const benign: Record<string, string> = tool === "bash" ? { command: "ls" } : { path: "a.txt" };
      expect(workspaceCallApprovalReason(tool, "confirm_each", benign, CTX)).not.toBeNull();
    }
  });
});

describe("conversation cwd lexical resolution", () => {
  test("empty -> root; relative -> resolved against root; lexical escape -> root", () => {
    expect(lexicalWorkspaceCwd(ROOT, null)).toBe(ROOT);
    expect(lexicalWorkspaceCwd(ROOT, "sub")).toBe(join(ROOT, "sub"));
    expect(lexicalWorkspaceCwd(ROOT, join(tmpdir(), "other"))).toBe(ROOT);
  });
});

describe("dangerous command denylist", () => {
  const dangerous = [
    "rm -rf /",
    "rm -fr /",
    "rm -rf ~",
    "rm -rf $HOME",
    "sudo rm -rf /",
    "rm -rf / --no-preserve-root",
    "rm -rf /etc",
    "rm -rf /usr && echo done",
    "rm -rf C:\\",
    "rm -rf c:/",
    'rm -rf "C:\\"',
    "del /s /q C:\\",
    "rd /s /q C:",
    "mkfs.ext4 /dev/sda1",
    "mkfs /dev/sdb",
    "format C:",
    "echo hi && diskpart",
    "dd if=/dev/zero of=/dev/sda",
    "cat /dev/urandom > /dev/sda",
    "chmod -R 777 /",
    'reg delete "HKLM\\SOFTWARE" /f',
    ":(){ :|:& };:",
  ];
  for (const cmd of dangerous) {
    test(`blocks: ${cmd}`, () => {
      expect(findDangerousCommandReason(cmd)).not.toBeNull();
    });
  }

  const safe = [
    "ls -la",
    "rm -rf ./build",
    "rm -rf node_modules",
    "rm -rf /tmp/mydir",
    "rm foo.txt",
    "rm -rf src/generated && bun run codegen",
    "git rm -r --cached .",
    "del build\\out.txt",
    "echo 'rm -rf /' > docs/danger-examples.md", // Literal text written to doc file, not executed
    "dd if=./disk.img of=./backup.img",
    "chmod 755 scripts/build.sh",
    "chmod -R 644 ./dist",
    "reg query HKCU\\Software",
    "format-code --all",
    "grep -r 'mkfs' docs/",
  ];
  for (const cmd of safe) {
    test(`allows: ${cmd}`, () => {
      expect(findDangerousCommandReason(cmd)).toBeNull();
    });
  }
});
