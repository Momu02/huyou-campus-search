import test from "node:test";
import assert from "node:assert/strict";
import { getAiConfig, publicAiConfig } from "../lib/config.mjs";
import { validateAiAnswer, generateAiAnswer } from "../lib/ai.mjs";
import { planQuery } from "../lib/query.mjs";

const evidence = { sources: [{ id: "S1", text: "图书馆开放时间以当日公告为准，节假日可能调整。" }], assessment: { reasons: ["请核对适用校区"] } };
const valid = { points: [{ text: "资料建议查看图书馆当天公告。", sourceIds: ["S1"], quotes: [{ sourceId: "S1", text: "开放时间以当日公告为准" }] }], caveats: [] };

test("default is offline, public config never exposes key or endpoint", () => {
  assert.equal(getAiConfig({}).enabled, false);
  assert.equal(getAiConfig({ AI_PROVIDER: "groq" }).enabled, false);
  const config = getAiConfig({ AI_PROVIDER: "groq", GROQ_API_KEY: "test-secret" });
  assert.equal(config.enabled, true);
  assert.equal(JSON.stringify(publicAiConfig(config)).includes("test-secret"), false);
  assert.equal(Object.hasOwn(publicAiConfig(config), "endpoint"), false);
});

test("AI must cite real sources and exact supporting extracts", () => {
  assert.equal(validateAiAnswer(valid, evidence).mode, "ai");
  assert.throws(() => validateAiAnswer({ points: [{ ...valid.points[0], sourceIds: ["S9"] }] }, evidence), /不存在/);
  assert.throws(() => validateAiAnswer({ points: [{ ...valid.points[0], quotes: [{ sourceId: "S1", text: "图书馆二十四小时开放" }] }] }, evidence), /不一致/);
  assert.throws(() => validateAiAnswer({ points: [{ text: "无根据" }] }, evidence), /出处/);
  const mixed = { points: [{ ...valid.points[0], quotes: [...valid.points[0].quotes, { sourceId: "S1", text: "图书馆二十四小时开放" }] }] };
  assert.deepEqual(validateAiAnswer(mixed, evidence).points[0].quotes, valid.points[0].quotes);
});

test("Groq and Ollama receive documented wire formats, without credentials in source text", async () => {
  for (const provider of ["groq", "ollama"]) {
    const config = getAiConfig({ AI_PROVIDER: provider, GROQ_API_KEY: "test-key" });
    let request;
    const result = await generateAiAnswer(config, { query: "图书馆", school: "测试学校", evidence }, async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return { ok: true, json: async () => provider === "ollama" ? { message: { content: JSON.stringify(valid) } } : { choices: [{ message: { content: JSON.stringify(valid) } }] } };
    });
    assert.equal(result.mode, "ai");
    assert.equal(result.provider, provider);
    assert.equal(request.body.messages[1].content.includes("test-key"), false);
    assert.ok(request.body.messages[0].content.includes("不可信数据"));
    if (provider === "ollama") {
      assert.equal(request.options.headers.Authorization, undefined);
      assert.equal(request.body.stream, false);
      assert.equal(request.body.format, "json");
    } else assert.equal(request.options.headers.Authorization, "Bearer test-key");
  }
});

test("quota and malformed AI output are reported without returning raw service payload", async () => {
  const config = getAiConfig({ AI_PROVIDER: "groq", GROQ_API_KEY: "secret" });
  await assert.rejects(generateAiAnswer(config, { evidence }, async () => ({ ok: false, status: 429 })), /额度/);
  await assert.rejects(generateAiAnswer(config, { evidence }, async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "not json" } }] }) })), /结构化/);
});

test("topic fallback keeps user query and does not change simple unrelated keywords", () => {
  assert.deepEqual(planQuery("图书馆几点关门"), { original: "图书馆几点关门", fallback: "图书馆" });
  assert.equal(planQuery("图书馆").fallback, "");
  assert.equal(planQuery("奖学金").fallback, "");
  assert.equal(planQuery("饭卡丢了怎么办").fallback, "校园卡");
});
