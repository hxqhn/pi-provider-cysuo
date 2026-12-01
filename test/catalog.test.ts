/**
 * Offline tests: catalog shape, request payload per model and thinking level, usage
 * parsing of a recorded Cysuo stream (usage arrives in two chunks), and the ernie-5.1
 * overflow normalization.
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
import { describe, expect, it } from "vitest";
import {
	BASE_URL,
	cysuoProvider,
	DEFAULT_MODEL_ID,
	MODELS,
	normalizeOverflowError,
	PROVIDER_ID,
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
