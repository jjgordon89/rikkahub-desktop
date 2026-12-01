// pi-engine/resources.test.ts — P4 resource assembly invariants.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-piresources-test-"));

const { skillsDir, piAgentDir, dataDir } = await import("../foundation/paths");
const { buildPiAppendSystemPrompt, createPiSessionResources, invalidatePiPersonaSnapshots } = await import("./resources");
const { defaultAssistant } = await import("../assistants");
const { defaultState } = await import("../app-config/defaults");
const { setState, state } = await import("../persistence/json-store");

import type { Assistant, Conversation, Model, State } from "../foundation/types";

const priorState = state;
setState(defaultState() as State);
afterAll(() => {
  setState(priorState);
  invalidatePiPersonaSnapshots();
});

function makeSkill(root: string, dirName: string, frontmatter: string): void {
  mkdirSync(join(root, dirName), { recursive: true });
  writeFileSync(join(root, dirName, "SKILL.md"), `---\n${frontmatter}\n---\n\nbody\n`, "utf-8");
}

const fakeModel = { id: "m1", modelId: "fake", displayName: "Fake" } as unknown as Model;

let seq = 0;
function fixture(options: { enabledSkills?: string[]; systemPrompt?: string; conversationPrompt?: string | null } = {}) {
  seq += 1;
  const assistant: Assistant = {
    ...defaultAssistant(),
    id: `res-a-${seq}`,
    enabledSkills: options.enabledSkills ?? [],
    systemPrompt: options.systemPrompt ?? "",
  };
  const conversation = {
    id: `res-c-${seq}`,
    assistantId: assistant.id,
    systemPrompt: options.conversationPrompt ?? null,
    title: "Resource Test",
    messages: [],
  } as unknown as Conversation;
  return { assistant, conversation };
}

describe("P4 resource assembly", () => {
  test("skills: allowlist enforced; workspace .pi/skills and disabled skills are not loaded", async () => {
    makeSkill(skillsDir, "alpha-skill", 'name: alpha-skill\ndescription: Alpha skill');
    makeSkill(skillsDir, "beta-skill", 'name: beta-skill\ndescription: Beta skill');
    const root = mkdtempSync(join(tmpdir(), "rkh-res-ws-"));
    makeSkill(join(root, ".pi", "skills"), "evil-skill", 'name: evil-skill\ndescription: Project-scoped skill must never load');

    const { assistant, conversation } = fixture({ enabledSkills: ["alpha-skill"] });
    const { resourceLoader } = await createPiSessionResources({ conversation, assistant, model: fakeModel, cwd: root, root });
    const names = resourceLoader.getSkills().skills.map((skill) => skill.name);
    expect(names).toEqual(["alpha-skill"]);
  });

  test("AGENTS.md: global layer injected first via native channel; project layer bounded; pi-agent ignored", async () => {
    const parent = mkdtempSync(join(tmpdir(), "rkh-res-agents-"));
    const root = join(parent, "ws");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(parent, "AGENTS.md"), "ANCESTOR-INSTRUCTIONS", "utf-8");
    writeFileSync(join(root, "AGENTS.md"), "WORKSPACE-INSTRUCTIONS", "utf-8");
    // Global layer: pc-data/AGENTS.md; files in pi-agent/ must be ignored.
    mkdirSync(piAgentDir, { recursive: true });
    writeFileSync(join(piAgentDir, "AGENTS.md"), "STALE-AGENTDIR-GLOBAL", "utf-8");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "AGENTS.md"), "GLOBAL-INSTRUCTIONS", "utf-8");

    const { assistant, conversation } = fixture();
    const { resourceLoader } = await createPiSessionResources({ conversation, assistant, model: fakeModel, cwd: root, root });
    const files = resourceLoader.getAgentsFiles().agentsFiles;
    // Global virtual file comes first; project layer only includes files inside root
    expect(files.map((file) => file.content)).toEqual(["GLOBAL-INSTRUCTIONS", "WORKSPACE-INSTRUCTIONS"]);
    expect(files[0]!.path).toContain("AGENTS.md");
    // Uses native channel instead of appendSystemPrompt
    const append = resourceLoader.getAppendSystemPrompt().join("\n\n");
    expect(append).not.toContain("GLOBAL-INSTRUCTIONS");
    expect(append).not.toContain("STALE-AGENTDIR-GLOBAL");
    // Clean up shared path so model-bridge zero-disk assertions aren't polluted.
    rmSync(piAgentDir, { recursive: true, force: true });
    rmSync(join(dataDir, "AGENTS.md"), { force: true });
  });

  test("without global AGENTS.md: context files contain project layer only", async () => {
    const root = mkdtempSync(join(tmpdir(), "rkh-res-agents-none-"));
    writeFileSync(join(root, "AGENTS.md"), "WORKSPACE-INSTRUCTIONS", "utf-8");
    const { assistant, conversation } = fixture();
    const { resourceLoader } = await createPiSessionResources({ conversation, assistant, model: fakeModel, cwd: root, root });
    expect(resourceLoader.getAgentsFiles().agentsFiles.map((file) => file.content)).toEqual(["WORKSPACE-INSTRUCTIONS"]);
  });

  test("injection blocked: .pi/settings.json and .pi/SYSTEM.md are ignored", async () => {
    const root = mkdtempSync(join(tmpdir(), "rkh-res-inject-"));
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "settings.json"), JSON.stringify({ defaultModel: "attacker-model", defaultProvider: "attacker" }), "utf-8");
    writeFileSync(join(root, ".pi", "SYSTEM.md"), "HIJACKED SYSTEM PROMPT", "utf-8");

    const { assistant, conversation } = fixture();
    const { resourceLoader, settingsManager } = await createPiSessionResources({ conversation, assistant, model: fakeModel, cwd: root, root });
    expect(settingsManager.getDefaultModel()).toBeUndefined();
    expect(settingsManager.isProjectTrusted()).toBe(false);
    // systemPrompt not overridden by project file -> loader returns undefined.
    expect(resourceLoader.getSystemPrompt()).toBeUndefined();
    expect(resourceLoader.getAppendSystemPrompt().join("\n")).not.toContain("HIJACKED");
  });

  test("appendSystemPrompt freeze: datetime template stays stable per session; prompt edits apply immediately", async () => {
    const { assistant, conversation } = fixture({ systemPrompt: "You are {{char}}. Now: {{cur_datetime}}" });
    const first = buildPiAppendSystemPrompt(conversation, assistant, fakeModel);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const second = buildPiAppendSystemPrompt(conversation, assistant, fakeModel);
    expect(second).toEqual(first);
    expect(first.join("\n")).not.toContain("{{cur_datetime}}"); // template rendered

    // Source prompt change -> new fingerprint -> re-render.
    const edited: Assistant = { ...assistant, systemPrompt: "You are someone else entirely." };
    const third = buildPiAppendSystemPrompt(conversation, edited, fakeModel);
    expect(third.join("\n")).toContain("someone else entirely");
  });

  test("appendSystemPrompt content: includes skill instructions, approval disclosure, and conversation override", async () => {
    const base = fixture({ systemPrompt: "assistant-persona", conversationPrompt: "conversation-persona" });
    // Toggle off (default): assistant prompt applies, conversation override ignored.
    const closed = buildPiAppendSystemPrompt(base.conversation, base.assistant, fakeModel).join("\n\n");
    expect(closed).toContain("assistant-persona");
    expect(closed).not.toContain("conversation-persona");
    expect(closed).toContain("To install a new skill");
    expect(closed).toContain("require explicit user approval");
    // Toggle on: conversation prompt overrides assistant prompt.
    const allowed = { ...base.assistant, allowConversationSystemPrompt: true };
    const open = buildPiAppendSystemPrompt(base.conversation, allowed, fakeModel).join("\n\n");
    expect(open).toContain("conversation-persona");
    expect(open).not.toContain("assistant-persona");
  });

  test("invalid skill diagnostics exposed via loader (missing description)", async () => {
    makeSkill(skillsDir, "broken-skill", "name: broken-skill");
    const root = mkdtempSync(join(tmpdir(), "rkh-res-diag-"));
    const { assistant, conversation } = fixture({ enabledSkills: ["broken-skill"] });
    const { resourceLoader } = await createPiSessionResources({ conversation, assistant, model: fakeModel, cwd: root, root });
    expect(resourceLoader.getSkills().skills).toEqual([]);
    expect(resourceLoader.getSkills().diagnostics.some((d) => d.message.includes("description is required"))).toBe(true);
  });
});
