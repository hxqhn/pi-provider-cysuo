/**
 * Offline tests: catalog shape, request payload per model and thinking level, usage
 * parsing of a recorded Cysuo stream (usage arrives in two chunks), default model selection
 * after /login, and the ernie-5.1 overflow normalization.
 */

import {
	type AssistantMessage,
	createModels,
	clampThinkingLevel,
	getSupportedThinkingLevels,
	isContextOverflow,
	type Message,
	type Model,
	type Tool,
} from "@earendil-works/pi-ai/compat";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import extension, {
	BASE_URL,
	cysuoProvider,
	DEFAULT_MODEL_ID,
	MODELS,
	normalizeOverflowError,
	PROVIDER_ID,
	restoreSavedDefault,
	saveDefaultModel,
	useCysuo,
} from "../index.ts";

const USAGE = {
	prompt_tokens: 288,
	completion_tokens: 74,
	total_tokens: 362,
	prompt_tokens_details: { cached_tokens: 256, cache_write_tokens: 0 },
	completion_tokens_details: { reasoning_tokens: 38 },
};

// Shape recorded from api.cysuo.com on 2026-12-01: reasoning deltas, a tool call
// whose continuation deltas carry empty id/type/name, then usage twice.
const chunk = (delta: object, extra: object = {}) => ({
	id: "chatcmpl-test",
	object: "chat.completion.chunk",
	created: 1,
	model: DEFAULT_MODEL_ID,
	service_tier: "default",
	choices: [{ index: 0, delta, finish_reason: null }],
	...extra,
});
const RECORDED_STREAM = [
	chunk({ role: "assistant", reasoning_content: "需要列目录。" }),
	chunk({ tool_calls: [{ id: "call_00_abc", index: 0, type: "function", function: { name: "ls", arguments: "" } }] }),
	chunk({ tool_calls: [{ id: "", index: 0, type: "", function: { name: "", arguments: '{"path"' } }] }),
	chunk({ tool_calls: [{ id: "", index: 0, type: "", function: { name: "", arguments: ': "."}' } }] }),
	{ ...chunk({}), choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: USAGE },
	{ ...chunk({}), choices: [], usage: USAGE },
];

function sse(events: object[]): Response {
	const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function models() {
	const m = createModels();
	m.setProvider(cysuoProvider());
	return m;
}

const model = (id = DEFAULT_MODEL_ID) => models().getModel(PROVIDER_ID, id) as Model<"openai-completions">;
const messages: Message[] = [{ role: "user", content: "列出当前目录", timestamp: 0 }];
const lsTool: Tool = {
	name: "ls",
	description: "List directory contents",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as Tool["parameters"],
};

type Level = "low" | "medium" | "high" | "max";

async function run(id: string, reasoning?: Level, opts: { tools?: Tool[]; response?: () => Response } = {}) {
	let payload: any;
	const result = await models().completeSimple(
		model(id),
		{ systemPrompt: "test", messages, tools: opts.tools },
		{
			apiKey: "test-key",
			reasoning,
			onPayload: (p) => {
				payload = p;
			},
			fetch: async () => (opts.response ?? (() => sse(RECORDED_STREAM)))(),
		},
	);
	return { payload, result };
}

describe("catalog", () => {
	it("registers three models under the cysuo provider, default first", () => {
		expect(cysuoProvider().getModels().map((m) => m.id)).toEqual([DEFAULT_MODEL_ID, "ernie-5.1", "glm-5.3"]);
		for (const m of cysuoProvider().getModels()) {
			expect(m.provider).toBe(PROVIDER_ID);
			expect(m.baseUrl).toBe(BASE_URL);
			expect(m.reasoning).toBe(true);
		}
	});

	it.each([
		[DEFAULT_MODEL_ID, 1_000_000, 393_216, ["text", "image"]],
		["ernie-5.1", 122_880, 65_536, ["text"]],
		["glm-5.3", 1_000_000, 131_072, ["text"]],
	])("%s limits and input types", (id, contextWindow, maxTokens, input) => {
		const m = model(id);
		expect(m.contextWindow).toBe(contextWindow);
		expect(m.maxTokens).toBe(maxTokens);
		expect(m.input).toEqual(input);
	});

	it("has non-zero prices (cache hit too, except ernie-5.1 which has no cache)", () => {
		for (const m of MODELS) {
			expect(m.cost.input).toBeGreaterThan(0);
			expect(m.cost.output).toBeGreaterThan(0);
			expect(m.cost.cacheWrite).toBe(0);
			if (m.id === "ernie-5.1") expect(m.cost.cacheRead).toBe(0);
			else expect(m.cost.cacheRead).toBeGreaterThan(0);
		}
	});

	it("does not leak mutations between provider instances", () => {
		cysuoProvider().getModels()[0]!.cost.input = 999;
		expect(cysuoProvider().getModels()[0]!.cost.input).not.toBe(999);
	});

	it("shows the provider as Cysuo and each model by its id only", () => {
		expect(cysuoProvider().name).toBe("Cysuo");
		for (const m of MODELS) expect(m.name).toBe(m.id);
	});
});

describe("default model selection", () => {
	const UNKNOWN = { provider: "unknown", id: "unknown", api: "unknown" } as unknown as Model<any>;
	const OTHER = { provider: "openrouter", id: "moonshotai/kimi-k2.7-code", api: "openai-completions" } as Model<any>;
	let agentDir: string;
	const settings = () => JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "pi-cysuo-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(agentDir, { recursive: true, force: true });
	});

	function fakePi(configured: () => boolean, initial: Model<any> = UNKNOWN) {
		const handlers = new Map<string, (event: any, ctx: any) => unknown>();
		let provider: ReturnType<typeof cysuoProvider> | undefined;
		const state = {
			model: initial as Model<any> | undefined,
			notes: [] as string[],
			branch: [] as { type: string }[],
			refreshes: [] as object[],
		};
		const pi = {
			on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers.set(name, handler),
			registerProvider: (p: ReturnType<typeof cysuoProvider>) => {
				provider = p;
			},
			setModel: async (model: Model<any>) => {
				if (!configured()) return false;
				state.model = model;
				return true;
			},
			getSettings: () => (existsSync(join(agentDir, "settings.json")) ? settings() : {}),
		};
		const ctx = {
			get model() {
				return state.model;
			},
			cwd: agentDir,
			scopedModels: [] as unknown[],
			sessionManager: { getBranch: () => state.branch },
			modelRegistry: {
				find: (p: string, id: string) => provider!.getModels().find((m) => m.provider === p && m.id === id),
				refresh: async (options: object) => {
					state.refreshes.push(options);
					return { aborted: false, errors: new Map() };
				},
			},
			ui: { notify: (message: string) => state.notes.push(message) },
		};
		extension(pi as any);
		const login = async () => {
			await handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
			const interaction = { signal: new AbortController().signal, prompt: async () => "key" };
			return provider!.auth.apiKey!.login!(interaction as any);
		};
		return { pi: pi as any, ctx: ctx as any, handlers, state, login };
	}

	it("selects and saves deepseek-v4.1-flash after /login once Pi has stored the key", async () => {
		let stored = false;
		const { state, login } = fakePi(() => stored);
		expect(await login()).toEqual({ type: "api_key", key: "key" });
		expect(state.model).toBe(UNKNOWN);
		stored = true;
		await expect.poll(() => state.notes).toEqual([
			`Selected ${PROVIDER_ID}/${DEFAULT_MODEL_ID} and saved it as the default model`,
		]);
		expect(state.model?.id).toBe(DEFAULT_MODEL_ID);
		expect(settings()).toMatchObject({ defaultProvider: PROVIDER_ID, defaultModel: DEFAULT_MODEL_ID });
	});

	it("switches from another provider's model after /login, keeping other settings", async () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "openrouter", theme: "dark" }));
		const { state, login } = fakePi(() => true, OTHER);
		await login();
		await expect.poll(() => state.model?.id).toBe(DEFAULT_MODEL_ID);
		await expect.poll(() => settings().defaultModel).toBe(DEFAULT_MODEL_ID);
		expect(settings()).toEqual({ defaultProvider: PROVIDER_ID, defaultModel: DEFAULT_MODEL_ID, theme: "dark" });
	});

	it("keeps and saves the current cysuo model when logging in again", async () => {
		const { state, login } = fakePi(() => true, model("glm-5.3"));
		await login();
		await expect.poll(() => state.notes).toEqual([`Saved ${PROVIDER_ID}/glm-5.3 as the default model`]);
		expect(state.model?.id).toBe("glm-5.3");
		expect(settings()).toMatchObject({ defaultProvider: PROVIDER_ID, defaultModel: "glm-5.3" });
	});

	it("selects on input only when no model is selected", async () => {
		const { pi, ctx, handlers, state } = fakePi(() => true);
		await handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		expect(state.model?.id).toBe(DEFAULT_MODEL_ID);
		state.model = OTHER;
		await handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		expect(state.model).toBe(OTHER);
		expect(await useCysuo(pi, ctx)).toBe(true);
		expect(state.model?.id).toBe(DEFAULT_MODEL_ID);
	});

	it("does nothing while the key is not configured", async () => {
		const { ctx, handlers, state } = fakePi(() => false);
		await handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		expect(state.model).toBe(UNKNOWN);
		expect(state.notes).toEqual([]);
		expect(existsSync(join(agentDir, "settings.json"))).toBe(false);
	});

	it("does not rewrite settings.json when the default is already saved", async () => {
		expect(await saveDefaultModel(model(), agentDir)).toBe(true);
		expect(await saveDefaultModel(model(), agentDir)).toBe(false);
	});
});

describe("saved default at startup (earendil-works/pi#8810)", () => {
	const OTHER = { provider: "openrouter", id: "moonshotai/kimi-k2.7-code", api: "openai-completions" } as Model<any>;

	function setup(opts: { saved?: object; configured?: boolean; current?: Model<any> } = {}) {
		const state = {
			model: opts.current ?? OTHER,
			notes: [] as string[],
			branch: [] as { type: string }[],
			scoped: [] as unknown[],
			refreshes: [] as object[],
		};
		const provider = cysuoProvider();
		const pi = {
			getSettings: () => opts.saved ?? { defaultProvider: PROVIDER_ID, defaultModel: "glm-5.3" },
			setModel: async (m: Model<any>) => {
				if (opts.configured === false) return false;
				state.model = m;
				return true;
			},
		} as any;
		const ctx = {
			get model() {
				return state.model;
			},
			get scopedModels() {
				return state.scoped;
			},
			sessionManager: { getBranch: () => state.branch },
			modelRegistry: {
				find: (p: string, id: string) => provider.getModels().find((m) => m.provider === p && m.id === id),
				refresh: async (options: object) => {
					state.refreshes.push(options);
					return { aborted: false, errors: new Map() };
				},
			},
			ui: { notify: (message: string) => state.notes.push(message) },
		} as any;
		return { pi, ctx, state };
	}

	it("selects the saved cysuo default when Pi started on another provider", async () => {
		const { pi, ctx, state } = setup();
		expect(await restoreSavedDefault(pi, ctx, ["node", "pi"])).toBe(true);
		expect(state.model.id).toBe("glm-5.3");
		expect(state.refreshes).toEqual([{ providers: [PROVIDER_ID], allowNetwork: false }]);
		expect(state.notes).toEqual([`Selected the saved default model ${PROVIDER_ID}/glm-5.3`]);
	});

	it("leaves the model alone when it already matches, or another default is saved", async () => {
		const same = setup({ current: model("glm-5.3") });
		expect(await restoreSavedDefault(same.pi, same.ctx, [])).toBe(false);
		const other = setup({ saved: { defaultProvider: "openrouter", defaultModel: OTHER.id } });
		expect(await restoreSavedDefault(other.pi, other.ctx, [])).toBe(false);
		const unknownModel = setup({ saved: { defaultProvider: PROVIDER_ID, defaultModel: "nope" } });
		expect(await restoreSavedDefault(unknownModel.pi, unknownModel.ctx, [])).toBe(false);
		expect(other.state.model).toBe(OTHER);
	});

	it.each([["--model"], ["--provider"], ["--models"], ["--model=openrouter/x"]])(
		"respects %s on the command line",
		async (flag) => {
			const { pi, ctx, state } = setup();
			expect(await restoreSavedDefault(pi, ctx, ["node", "pi", flag, "x"])).toBe(false);
			expect(state.model).toBe(OTHER);
		},
	);

	it("respects model scoping, resumed sessions and a missing key", async () => {
		const scoped = setup();
		scoped.state.scoped = [{ model: OTHER }];
		expect(await restoreSavedDefault(scoped.pi, scoped.ctx, [])).toBe(false);
		const resumed = setup();
		resumed.state.branch = [{ type: "model_change" }, { type: "message" }];
		expect(await restoreSavedDefault(resumed.pi, resumed.ctx, [])).toBe(false);
		const noKey = setup({ configured: false });
		expect(await restoreSavedDefault(noKey.pi, noKey.ctx, [])).toBe(false);
		expect(noKey.state.model).toBe(OTHER);
		expect(noKey.state.notes).toEqual([]);
	});
});

describe("request payload: deepseek-v4.1-flash", () => {
	it("disables thinking explicitly when off (the endpoint thinks by default)", async () => {
		const { payload } = await run(DEFAULT_MODEL_ID);
		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload.reasoning_effort).toBeUndefined();
		expect(payload.enable_thinking).toBeUndefined();
		expect(payload.store).toBeUndefined();
		expect(payload.max_tokens).toBe(393_216);
		expect(payload.max_completion_tokens).toBeUndefined();
		expect(payload.stream_options).toEqual({ include_usage: true });
	});

	it.each(["high", "max"] as const)("sends thinking enabled + reasoning_effort=%s", async (level) => {
		const { payload } = await run(DEFAULT_MODEL_ID, level);
		expect(payload.thinking).toEqual({ type: "enabled" });
		expect(payload.reasoning_effort).toBe(level);
	});

	it("does not send tool_stream", async () => {
		const { payload } = await run(DEFAULT_MODEL_ID, "high", { tools: [lsTool] });
		expect(payload.tool_stream).toBeUndefined();
	});
});

describe("request payload: ernie-5.1", () => {
	it("disables thinking when off", async () => {
		const { payload } = await run("ernie-5.1");
		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload.reasoning_effort).toBeUndefined();
		expect(payload.max_tokens).toBe(65_536);
	});

	it.each(["medium", "high", "max"] as const)("maps %s to thinking enabled without reasoning_effort", async (level) => {
		const { payload } = await run("ernie-5.1", level);
		expect(payload.thinking).toEqual({ type: "enabled" });
		expect(payload.reasoning_effort).toBeUndefined();
	});

	it("offers only off and high", () => {
		expect(getSupportedThinkingLevels(model("ernie-5.1"))).toEqual(["off", "high"]);
	});
});

describe("request payload: glm-5.3", () => {
	it("sends no thinking field when no level is requested (the model always thinks)", async () => {
		const { payload } = await run("glm-5.3");
		expect(payload.thinking).toBeUndefined();
		expect(payload.reasoning_effort).toBeUndefined();
		expect(payload.enable_thinking).toBeUndefined();
		expect(payload.max_tokens).toBe(131_072);
	});

	it.each([
		["low", "low"],
		["medium", "high"],
		["high", "high"],
		["max", "max"],
	] as const)("maps %s to thinking enabled + reasoning_effort=%s", async (level, effort) => {
		const { payload } = await run("glm-5.3", level);
		expect(payload.thinking).toEqual({ type: "enabled" });
		expect(payload.reasoning_effort).toBe(effort);
	});

	it("offers low, high and max but not off", () => {
		expect(getSupportedThinkingLevels(model("glm-5.3"))).toEqual(["low", "high", "max"]);
		// --thinking off and /thinking off are clamped to the nearest supported level.
		expect(clampThinkingLevel(model("glm-5.3"), "off")).toBe("low");
	});

	it("sends tool_stream when tools are present", async () => {
		expect((await run("glm-5.3", "high", { tools: [lsTool] })).payload.tool_stream).toBe(true);
		expect((await run("glm-5.3", "high")).payload.tool_stream).toBeUndefined();
	});
});

describe("response parsing", () => {
	it("parses reasoning, a split tool call, and usage with cache hits", async () => {
		const { result } = await run(DEFAULT_MODEL_ID, "high");
		expect(result.stopReason).toBe("toolUse");
		const kinds = result.content.map((c) => c.type);
		expect(kinds).toEqual(["thinking", "toolCall"]);
		const call = result.content[1] as { id: string; name: string; arguments: unknown };
		expect(call).toMatchObject({ id: "call_00_abc", name: "ls", arguments: { path: "." } });
		expect(result.usage.cacheRead).toBe(256);
		expect(result.usage.input).toBe(288 - 256);
		expect(result.usage.output).toBe(74);
		expect(result.usage.cost.total).toBeGreaterThan(0);
	});
});

describe("overflow normalization", () => {
	// Body returned by ernie-5.1 for a 140K-token input (2026-11-20).
	const ERNIE_OVERFLOW_BODY = {
		error: { code: "invalid_argument", message: "input token limit is 122880", type: "invalid_request_error" },
		id: "as-59gpybip2u",
	};
	const errorResponse = (status: number, body: object) => () =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

	it("turns ernie-5.1's overflow error into one Pi recognizes", async () => {
		const { result } = await run("ernie-5.1", undefined, { response: errorResponse(400, ERNIE_OVERFLOW_BODY) });
		expect(result.stopReason).toBe("error");
		expect(isContextOverflow(result)).toBe(false);
		const fixed = normalizeOverflowError(result);
		expect(fixed).toBeDefined();
		expect(fixed!.errorMessage).toContain("input token limit is 122880");
		expect(isContextOverflow(fixed!)).toBe(true);
		expect(normalizeOverflowError(fixed!)).toBeUndefined();
	});

	it("leaves rate limits, server errors and other providers alone", async () => {
		const limited = await run("ernie-5.1", undefined, {
			response: errorResponse(429, { code: 42900, message: "rate limiting:concurrency limit exceeded" }),
		});
		expect(normalizeOverflowError(limited.result)).toBeUndefined();
		const server = await run(DEFAULT_MODEL_ID, undefined, { response: errorResponse(500, {}) });
		expect(normalizeOverflowError(server.result)).toBeUndefined();
		const other = { provider: "other", stopReason: "error", errorMessage: "input token limit is 1" } as AssistantMessage;
		expect(normalizeOverflowError(other)).toBeUndefined();
	});
});
