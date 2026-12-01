// Read-only display copy of the native pi engine compaction prompt (Settings -> Models ->
// Scene Models -> Compaction Prompt -> Workspace Engine tab).
//
// Why a copy: SUMMARIZATION_PROMPT in vendor (pi/packages/coding-agent/src/core/compaction/compaction.ts)
// is a module-private constant, and the upstream-only policy for pi/ forbids adding exports for UI display.
// Reading the vendor source at runtime is also impossible (compiled binary does not ship source).
//
// Drift guard: compaction-prompt-text.test.ts compares this copy verbatim against the vendor source,
// failing on pi upgrades that change the prompt so this copy stays in sync.
//
// Scope: displays only the primary initial compaction prompt. Incremental update
// (UPDATE_SUMMARIZATION_PROMPT) and split-turn prefix summary (TURN_PREFIX_SUMMARIZATION_PROMPT)
// are variants of the same mechanism and are noted in the UI tab description instead.
export const PI_COMPACTION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;
