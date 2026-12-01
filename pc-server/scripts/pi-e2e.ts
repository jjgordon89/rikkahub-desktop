// P1 live-model e2e verification script (dev-only).
// Usage: cd pc-server && bun scripts/pi-e2e.ts [modelId or displayName]
// Security: never print apiKey; only provider name/type/baseUrl and model id.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAgentSession } from "../../pi/packages/coding-agent/src/core/sdk.ts";
import { SessionManager } from "../../pi/packages/coding-agent/src/core/session-manager.ts";
import { installProxyFetchInterceptor, primeSystemProxyCache, applyEffectiveProxy } from "../foundation/net";
import { statePath } from "../foundation/paths";
import type { Model, Provider } from "../foundation/types";
import { createPiModelRuntime, mapProviderModelToPi } from "../pi-engine/model-bridge";

// Match production (bootstrap.ts): install proxy interceptor + branded UA.
function readState(): { settings: { providers: Provider[]; proxyConfig?: unknown } } {
	return JSON.parse(readFileSync(statePath, "utf-8")) as {
		settings: { providers: Provider[]; proxyConfig?: unknown };
	};
}

function pickTarget(wanted: string | undefined): { provider: Provider; model: Model } {
	const state = readState();
	const providers = state.settings.providers.filter((p) => p.enabled);
	if (wanted) {
		// Match by id, modelId, or displayName for convenience.
		for (const providerItem of providers) {
			const modelItem = providerItem.models.find(
				(m) => m.id === wanted || m.modelId === wanted || m.displayName === wanted,
			);
			if (modelItem) return applyOverwrite(providerItem, modelItem);
		}
		throw new Error(`Model not found among enabled providers: ${wanted}`);
	}
	for (const providerItem of providers) {
		const modelItem = providerItem.models.find((m) => m.type === "CHAT");
		if (modelItem) return applyOverwrite(providerItem, modelItem);
	}
	throw new Error("No enabled provider has a CHAT model configured");
}

/** Expand providerOverwrite, matching model-providers findModel semantics. */
function applyOverwrite(providerItem: Provider, modelItem: Model): { provider: Provider; model: Model } {
	const overwrite = modelItem.providerOverwrite;
	if (overwrite && typeof overwrite === "object" && overwrite.type) {
		return {
			provider: { ...providerItem, ...overwrite, id: providerItem.id, models: [] } as Provider,
			model: modelItem,
		};
	}
	return { provider: providerItem, model: modelItem };
}

async function main(): Promise<void> {
	// Install proxy interceptor before selecting target so all pi SDK fetches inherit proxy & UA.
	const proxyConfig = readState().settings.proxyConfig as import("../foundation/types").ProxyConfig;
	installProxyFetchInterceptor(() => proxyConfig);
	await primeSystemProxyCache();
	applyEffectiveProxy(proxyConfig);

	const { provider, model } = pickTarget(process.argv[2]);
	console.log(`[pi-e2e] provider: ${provider.name} (type=${provider.type}, baseUrl=${provider.baseUrl})`);
	console.log(`[pi-e2e] model: ${model.modelId} (${model.displayName})`);

	const mapped = mapProviderModelToPi(provider, model);
	if (!mapped.ok) throw new Error(`Mapping failed: ${mapped.reason}`);
	if (mapped.mapping.kind === "registered") {
		console.log(`[pi-e2e] pi api: ${mapped.mapping.config.api}, baseUrl: ${mapped.mapping.config.baseUrl}`);
	} else {
		console.log(`[pi-e2e] pi builtin provider: ${mapped.mapping.providerId} (subscription provider, builtin definition is authoritative)`);
	}

	const { runtime, model: piModel } = await createPiModelRuntime(mapped.mapping);
	console.log(`[pi-e2e] resolved: ${piModel.provider}/${piModel.id} api=${piModel.api} baseUrl=${piModel.baseUrl}`);

	const tmpRoot = mkdtempSync(join(tmpdir(), "pi-e2e-"));
	try {
		const started = Date.now();
		const { session, modelFallbackMessage } = await createAgentSession({
			cwd: join(tmpRoot, "workdir"),
			agentDir: join(tmpRoot, "agent"),
			modelRuntime: runtime,
			model: piModel,
			sessionManager: SessionManager.inMemory(join(tmpRoot, "workdir")),
		});
		if (modelFallbackMessage) console.log(`[pi-e2e] fallback: ${modelFallbackMessage}`);

		const seenEventTypes: string[] = [];
		let assistantText = "";
		let usage: unknown;
		const turnDone = new Promise<void>((resolve) => {
			session.subscribe((event) => {
				seenEventTypes.push(event.type);
				if (event.type === "message_end") {
					const message = (event as { message?: { role?: string; content?: unknown; usage?: unknown; errorMessage?: string } })
						.message;
					if (message?.role === "assistant") {
						usage = message.usage;
						if (message.errorMessage) console.error(`[pi-e2e] Model error: ${message.errorMessage}`);
						if (Array.isArray(message.content)) {
							assistantText = message.content
								.filter((c): c is { type: "text"; text: string } => (c as { type?: string }).type === "text")
								.map((c) => c.text)
								.join("");
						}
					}
				}
				if (event.type === "agent_end") resolve();
			});
		});

		const timeout = new Promise<never>((_, reject) => {
			setTimeout(() => reject(new Error(`60s timeout; events seen: ${seenEventTypes.join(",")}`)), 60_000);
		});
		await Promise.race([Promise.all([session.prompt("Reply with a single number only: 1+1=?"), turnDone]), timeout]);

		console.log(`[pi-e2e] events: ${[...new Set(seenEventTypes)].join(", ")}`);
		console.log(`[pi-e2e] assistant: ${JSON.stringify(assistantText)}`);
		console.log(`[pi-e2e] usage: ${JSON.stringify(usage)}`);
		console.log(`[pi-e2e] Elapsed ${Date.now() - started}ms`);
		if (!assistantText.trim()) throw new Error("Model returned no text");
		console.log("[pi-e2e] PASS: live-model e2e turn succeeded with zero interactive prompts");
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
}

await main();
process.exit(0);
