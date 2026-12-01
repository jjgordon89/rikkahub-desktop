// Single entry point for typechecking (bun run typecheck).
//
// Background: pc-server imports vendored pi source directly, so a single tsc program pulls in the entire pi graph
// and re-checks pi internals with our stricter flags (noUnusedLocals, etc.), creating unrelated noise
// (pi patch rule: only functional patches marked [RIKKAHUB PATCH] are allowed; never edit its source just to silence warnings;
// its internal quality is gated by upstream CI with its own tsconfig; see root CLAUDE.md
// section "pi vendor maintenance guide" for the full upgrade/rebuild process).
// Therefore: filter out diagnostics inside pi/ files and only enforce our own files + our usage of pi —
// any diagnostic on our side (including type errors calling pi APIs) still fails. After editing pi files, run
// bare `bunx tsc` manually to verify no new diagnostics in that file (filtering would hide type errors in the patch itself).
import { join } from "node:path";

const pcServerDir = join(import.meta.dir, "..");

const proc = Bun.spawnSync(["bunx", "tsc", "--noEmit", "--pretty", "false"], {
	cwd: pcServerDir,
	stdout: "pipe",
	stderr: "pipe",
});

const output = `${proc.stdout.toString()}${proc.stderr.toString()}`;
const diagnosticStart = /^(.+?)\(\d+,\d+\): (error|warning) TS\d+:/;

let keptErrorCount = 0;
let droppedCount = 0;
let droppingContinuation = false;
const keptLines: string[] = [];

for (const line of output.split(/\r?\n/)) {
	const match = line.match(diagnosticStart);
	if (match) {
		const normalizedFile = match[1]!.replaceAll("\\", "/");
		const isInsidePi = normalizedFile.startsWith("../pi/") || normalizedFile.includes("/pi/packages/");
		droppingContinuation = isInsidePi;
		if (isInsidePi) {
			droppedCount++;
			continue;
		}
		if (match[2] === "error") keptErrorCount++;
		keptLines.push(line);
		continue;
	}
	// Indented lines are continuation details for the previous diagnostic and follow its keep/drop decision.
	if (droppingContinuation && (line.startsWith(" ") || line.startsWith("\t"))) continue;
	droppingContinuation = false;
	if (line.trim() !== "") keptLines.push(line);
}

if (keptLines.length > 0) console.log(keptLines.join("\n"));
console.log(`[typecheck] Our errors: ${keptErrorCount} | Filtered pi internal diagnostics: ${droppedCount}`);
process.exit(keptErrorCount > 0 ? 1 : 0);
