// P0->P2 smoke script (updated for P7 unified conversation data): verifies vendored pi engine
// end-to-end (provider config -> model-bridge -> runner -> event-bridge -> GenerationEvent -> Message.parts).
// Run: cd pc-server && bun scripts/pi-spike.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Pin sandbox data dir before importing business modules (paths.ts locks on first import).
const spikeDataDir = mkdtempSync(join(tmpdir(), "pi-spike-data-"));
process.env.RIKKAHUB_PC_DATA_DIR = spikeDataDir;

const { message } = await import("../foundation/utils");
const { model, provider } = await import("../model-providers");
const { createGenerationEventApplier } = await import("../conversations/generation-apply");
const { runPiGeneration } = await import("../pi-engine/runner");
const { startFakeOpenAiSse } = await import("../test-utils/fake-openai-sse");

const SPIKE_PROVIDER_ID = "00000000-0000-4000-8000-000000000001";
const FAKE_REPLY = "hello from fake model";

async function main(): Promise<void> {
	const cwd = mkdtempSync(join(tmpdir(), "pi-spike-cwd-"));
	const server = await startFakeOpenAiSse([
		{ content: FAKE_REPLY, usage: { prompt_tokens: 7, completion_tokens: 5 } },
		{ content: "second turn reply", usage: { prompt_tokens: 21, completion_tokens: 4 } },
	]);

	try {
		const ourProvider = provider({
			id: SPIKE_PROVIDER_ID,
			name: "Spike Provider",
			baseUrl: server.baseUrl,
			apiKey: "sk-spike-fake",
		});
		const ourModel = model("fake-model", "Spike Fake Model");

		// Generation target for one turn (mirrors generateAnswer).
		const assistantMessage = message("ASSISTANT", [], ourModel.id);
		assistantMessage.parts = [{ type: "loading", label: "正在生成回复" }];
		const node = { id: "spike-node", messages: [assistantMessage], selectIndex: 0 };
		const conversation = {
			id: "spike-conv",
			assistantId: "spike-assistant",
			systemPrompt: null,
			title: "",
			messages: [node],
			chatSuggestions: [],
			isPinned: false,
			createAt: Date.now(),
			updateAt: Date.now(),
		};
		const apply = createGenerationEventApplier({ conversation, node, message: assistantMessage });

		const first = await runPiGeneration({
			provider: ourProvider,
			model: ourModel,
			conversationId: conversation.id,
			cwd,
			history: [],
			promptText: "Say hello",
			sink: apply,
		});
		console.log("[pi-spike] turn1 text:", JSON.stringify(first.text), "degraded:", first.degradedMessageIds);
		console.log("[pi-spike] turn1 parts:", JSON.stringify(assistantMessage.parts));
		console.log("[pi-spike] turn1 usage:", JSON.stringify(assistantMessage.usage));

		if (first.text !== FAKE_REPLY) throw new Error("turn1 text mismatch");
		if (first.capturedCompactions.length) throw new Error("turn1 should not produce compaction records");
		const textPart = assistantMessage.parts.find((part) => part.type === "text");
		if (!textPart || (textPart as { text?: string }).text !== FAKE_REPLY) throw new Error("text part not written");
		if (assistantMessage.parts.some((part) => part.type === "loading")) throw new Error("loading placeholder not stripped");
		if (!assistantMessage.usage) throw new Error("usage not merged");

		// Turn 2 (P7): hydrate turn 1 Q&A as history and verify it is replayed upstream.
		const user1 = message("USER", [{ type: "text", text: "Say hello" }]);
		const asst1 = message("ASSISTANT", [{ type: "text", text: FAKE_REPLY }]);
		const second = await runPiGeneration({
			provider: ourProvider,
			model: ourModel,
			conversationId: conversation.id,
			cwd,
			history: [user1, asst1],
			promptText: "And again",
			sink: apply,
		});
		console.log("[pi-spike] turn2 text:", JSON.stringify(second.text));
		const secondRequest = server.requests[1] as { messages?: unknown[] };
		const replay = JSON.stringify(secondRequest?.messages ?? []);
		if (!replay.includes(FAKE_REPLY) || !replay.includes("Say hello") || !replay.includes("And again")) {
			throw new Error("turn2 upstream request missing hydrated turn 1 context");
		}

		console.log("[pi-spike] PASS: config -> bridge -> runner (P7 history hydration) -> event-bridge -> parts + DB history replay");
	} finally {
		await server.close();
		rmSync(spikeDataDir, { recursive: true, force: true });
	}
}

await main();
process.exit(0);
