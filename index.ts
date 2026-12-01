/**
 * 词元所 (Cysuo) provider for Pi.
 *
 * Endpoint: https://api.cysuo.com/v1 (OpenAI Chat Completions)
 * Auth:     `/login cysuo` (stored in ~/.pi/agent/auth.json) or $CYSUO_API_KEY.
 *           Paste the bare key, without a "Bearer " prefix.
 * Models:   deepseek-v4.1-flash (default), ernie-5.1, glm-5.3.
 *
 * Every model and compat value below was checked against the live endpoint on
 * 2026-12-01; see README.md "Verified behavior".
 */

import {
	type AssistantMessage,
	createProvider,
	envApiKeyAuth,
	type Model,
	openAICompletionsApi,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const PROVIDER_ID = "cysuo";
export const BASE_URL = "https://api.cysuo.com/v1";
export const ENV_VAR = "CYSUO_API_KEY";
export const DEFAULT_MODEL_ID = "deepseek-v4.1-flash";

// CNY prices are converted to USD per 1M tokens, the unit Pi uses for cost.
// Provisional rate; recompute when prices or the rate change.
const CNY_PER_USD = 6.67;
const usd = (cny: number) => Math.round((cny / CNY_PER_USD) * 1e6) / 1e6;

// Shared by all three models: max_tokens is honored, system/developer/mid-conversation
// system messages all work (system is used), strict tools are accepted, store is not sent,
// and replaying tool-call history without reasoning_content returns 200.
const COMMON_COMPAT = {
	supportsStore: false,
	supportsDeveloperRole: false,
	supportsMidConvoSystemMessages: true,
	maxTokensField: "max_tokens",
	supportsLongCacheRetention: false,
	supportsStrictMode: true,
	requiresReasoningContentOnAssistantMessages: false,
} as const;

export const MODELS: Model<"openai-completions">[] = [
	{
		id: DEFAULT_MODEL_ID,
		name: "DeepSeek V4.1 Flash (词元所)",
		api: "openai-completions",
		baseUrl: BASE_URL,
		provider: PROVIDER_ID,
		// Thinking is on when no thinking field is sent.
		reasoning: true,
		// Pi sends thinking:{type:"disabled"} for off (off must not be null) and
		// thinking:{type:"enabled"} + reasoning_effort for high / max.
		thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max" },
		// image_url content is accepted and understood.
		input: ["text", "image"],
		// https://cysuo.com/model-market/deepseek-v4.1-flash?region=guangzhou, default route
		// (博川科技, ~99% of the model's calls): CNY 0.74 input / 2.96 output / 0.0148 cache hit.
		// The usage never reports cache_write_tokens, so cacheWrite is 0.
		cost: { input: usd(0.74), output: usd(2.96), cacheRead: usd(0.0148), cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 393_216,
		compat: { ...COMMON_COMPAT, supportsReasoningEffort: true, thinkingFormat: "deepseek" },
	},
	{
		id: "ernie-5.1",
		name: "ERNIE 5.1 (词元所)",
		api: "openai-completions",
		baseUrl: BASE_URL,
		provider: PROVIDER_ID,
		// Thinking is on by default; thinking:{type:"disabled"} turns it off.
		// reasoning_effort is accepted but has no effect, so only off / high are offered.
		reasoning: true,
		thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null },
		// image_url returns 400 "image_url is only supported by certain models".
		input: ["text"],
		// https://cysuo.com/model-market/ernie-5.1?region=guangzhou, only route (千帆):
		// CNY 4 input / 18 output. No prompt caching (usage has no cached_tokens).
		cost: { input: usd(4), output: usd(18), cacheRead: 0, cacheWrite: 0 },
		// Over-long input fails with "input token limit is 122880"; the page says 128K.
		contextWindow: 122_880,
		// max_tokens above 65536 returns 400.
		maxTokens: 65_536,
		compat: { ...COMMON_COMPAT, supportsReasoningEffort: false, thinkingFormat: "deepseek" },
	},
	{
		id: "glm-5.3",
		name: "GLM-5.3 (词元所)",
		api: "openai-completions",
		baseUrl: BASE_URL,
		provider: PROVIDER_ID,
		// Always thinks: thinking:{type:"disabled"}, enable_thinking:false and
		// reasoning_effort:"none" all return 400. off is null so Pi never offers it, and the
		// deepseek format then sends no thinking field at all when no level is requested
		// (e.g. summaries with thinking off), which the server accepts. The zai format would
		// send thinking:{type:"disabled"} there and fail.
		reasoning: true,
		// reasoning_effort accepts low / high / max; medium and xhigh return 400.
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
		// Only text content parts are accepted.
		input: ["text"],
		// https://cysuo.com/model-market/glm-5.3?region=guangzhou, highest-volume route
		// (博川科技): CNY 4.64 input / 16.24 output / 1.16 cache hit.
		cost: { input: usd(4.64), output: usd(16.24), cacheRead: usd(1.16), cacheWrite: 0 },
		contextWindow: 1_000_000,
		// max_tokens above 131072 returns 400 (the page's 1M is the context, not the output).
		maxTokens: 131_072,
		compat: {
			...COMMON_COMPAT,
			supportsReasoningEffort: true,
			thinkingFormat: "deepseek",
			// tool_stream:true is accepted and streams tool arguments.
			zaiToolStream: true,
		},
	},
];

// ernie-5.1 reports overflow as 400 "input token limit is 122880", which Pi's overflow
// patterns do not recognize, so Pi would not compact and retry.
const ERNIE_OVERFLOW = /input token limit is \d+/i;

/**
 * Marks Cysuo overflow errors so Pi's generic `context_length_exceeded` pattern matches.
 * Returns undefined for every other message, including 429 / 5xx errors.
 */
export function normalizeOverflowError(message: AssistantMessage): AssistantMessage | undefined {
	if (message.provider !== PROVIDER_ID || message.stopReason !== "error") return undefined;
	const text = message.errorMessage;
	if (!text || !ERNIE_OVERFLOW.test(text) || /context_length_exceeded/i.test(text)) return undefined;
	return { ...message, errorMessage: `context_length_exceeded: ${text}` };
}

export function cysuoProvider() {
	return createProvider({
		id: PROVIDER_ID,
		name: "词元所 Cysuo",
		baseUrl: BASE_URL,
		auth: { apiKey: envApiKeyAuth("词元所 Cysuo API key", [ENV_VAR]) },
		models: structuredClone(MODELS),
		api: openAICompletionsApi(),
	});
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider(cysuoProvider());
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		const message = normalizeOverflowError(event.message);
		return message ? { message } : undefined;
	});
}
