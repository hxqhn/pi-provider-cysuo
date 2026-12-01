/**
 * Live tests against https://api.cysuo.com/v1. Skipped unless CYSUO_API_KEY is set.
 * Run sequentially: the endpoint returns 429 under bursts of long thinking requests.
 *
 *   CYSUO_API_KEY=... npm run test:live
 */

import { createModels, type Message, type Model, type Tool } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { cysuoProvider, DEFAULT_MODEL_ID, PROVIDER_ID } from "../index.ts";

const KEY = process.env.CYSUO_API_KEY;

function setup(id: string) {
	const models = createModels();
	models.setProvider(cysuoProvider());
	const model = models.getModel(PROVIDER_ID, id) as Model<"openai-completions">;
	return { models, model };
}

const user = (content: Message["content"]): Message => ({ role: "user", content, timestamp: Date.now() }) as Message;
const text = (r: { content: { type: string; text?: string }[] }) =>
	r.content.map((c) => (c.type === "text" ? c.text : "")).join("");

const lsTool: Tool = {
	name: "ls",
	description: "List directory contents",
	parameters: {
		type: "object",
		properties: { path: { type: "string" } },
		required: ["path"],
	} as Tool["parameters"],
};

// 8x8 red PNG
const RED_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC";

const CASES = [
	{ id: DEFAULT_MODEL_ID, canTurnOff: true, levels: ["high", "max"] as const },
	{ id: "ernie-5.1", canTurnOff: true, levels: ["high"] as const },
	{ id: "glm-5.3", canTurnOff: false, levels: ["low", "high", "max"] as const },
];

describe.skipIf(!KEY).sequential.each(CASES)("live api.cysuo.com $id", { timeout: 180_000 }, ({ id, canTurnOff, levels }) => {
	it("answers without a thinking level (off where supported)", async () => {
		const { models, model } = setup(id);
		const r = await models.completeSimple(model, { messages: [user("1+1=? 只回答数字")] }, { apiKey: KEY });
		expect(r.stopReason, r.errorMessage).toBe("stop");
		if (canTurnOff) expect(r.content.some((c) => c.type === "thinking")).toBe(false);
		expect(text(r)).toContain("2");
		expect(r.usage.cost.total).toBeGreaterThan(0);
	});

	it.each(levels)("returns thinking at %s", async (reasoning) => {
		const { models, model } = setup(id);
		const r = await models.completeSimple(model, { messages: [user("17*23=? 只回答数字")] }, { apiKey: KEY, reasoning });
		expect(r.stopReason, r.errorMessage).toBe("stop");
		expect(r.content.some((c) => c.type === "thinking")).toBe(true);
		expect(text(r)).toContain("391");
	});

	it("runs a tool round trip", async () => {
		const { models, model } = setup(id);
		const context = { messages: [user("列出当前目录的文件，然后告诉我有几个文件")], tools: [lsTool] };
		const first = await models.completeSimple(model, context, { apiKey: KEY, reasoning: "high" });
		expect(first.stopReason, first.errorMessage).toBe("toolUse");
		const call = first.content.find((c) => c.type === "toolCall");
		expect(call).toBeDefined();
		if (call?.type !== "toolCall") return;
		context.messages.push(first, {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "a.txt\nb.txt\nc.md" }],
			isError: false,
			timestamp: Date.now(),
		} as Message);
		const second = await models.completeSimple(model, context, { apiKey: KEY, reasoning: "high" });
		expect(second.stopReason, second.errorMessage).toBe("stop");
		expect(text(second)).toMatch(/3|三/);
	});
});

describe.skipIf(!KEY).sequential("live api.cysuo.com misc", { timeout: 180_000 }, () => {
	it("understands image input on deepseek-v4.1-flash", async () => {
		const { models, model } = setup(DEFAULT_MODEL_ID);
		const content = [
			{ type: "text" as const, text: "这张图片是什么颜色？一个词回答" },
			{ type: "image" as const, data: RED_PNG, mimeType: "image/png" },
		];
		const r = await models.completeSimple(model, { messages: [user(content)] }, { apiKey: KEY });
		expect(r.stopReason, r.errorMessage).toBe("stop");
		expect(text(r)).toContain("红");
	});

	it("reports an invalid key as an error", async () => {
		const { models, model } = setup(DEFAULT_MODEL_ID);
		const r = await models.completeSimple(model, { messages: [user("hi")] }, { apiKey: "invalid-key" });
		expect(r.stopReason).toBe("error");
		expect(r.errorMessage).toMatch(/401|api key is invalid/);
	});
});
