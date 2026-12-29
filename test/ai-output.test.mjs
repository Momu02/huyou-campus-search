import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { analyzeAiResearch, planAiResearch, validateResearchAnswer } from "../lib/ai.mjs";

const config = { enabled: true, provider: "custom", endpoint: "http://localhost:1234/v1/chat/completions", model: "test-model", apiKey: "private-output-test-key", timeoutMs: 5000 };
const evidence = { sources: [{ id: "S1", text: "今年选课时间请以教务处正式通知为准，社区讨论可能来自往年。" }] };
const context = { school: "测试大学", query: "今年什么时候选课", evidence };
const answer = { points: [{ text: "现有资料建议核对教务处正式通知，不能据社区讨论直接确定今年的选课日期。", sourceIds: ["S1"], quotes: [{ sourceId: "S1", text: "今年选课时间请以教务处正式通知为准" }] }], gaps: ["缺少本学期正式选课通知与日期。"] };
const plan = { intent: "查找当前学期选课时间的依据", queries: [{ query: "选课", purpose: "查找选课安排相关原文" }], aspects: ["适用学期", "正式安排"] };
function completion(content, { provider = "custom", truncated = false } = {}) {
  return { ok: true, json: async () => provider === "ollama"
    ? { message: { content }, done_reason: truncated ? "length" : "stop" }
    : { choices: [{ message: { content }, finish_reason: truncated ? "length" : "stop" }] } };
}

test("brief prose and Markdown fences around one complete JSON answer do not discard a valid analysis", async () => {
  for (const wrap of [value => `\uFEFF${value}`, value => `\n\`\`\`json\n${value}\n\`\`\``, value => `根据资料整理如下：\n\`\`\`JSON\n${value}\n\`\`\`\n以上仅供核对。`]) {
    let calls = 0;
    const result = await analyzeAiResearch(config, context, async () => { calls++; return completion(wrap(JSON.stringify(answer))); });
    assert.equal(calls, 1);
    assert.equal(result.points[0].sourceIds[0], "S1");
    assert.deepEqual(result.points[0].quotes, answer.points[0].quotes);
  }
  let calls = 0;
  const result = await planAiResearch(config, context, async () => { calls++; return completion(`检索计划如下：\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``); });
  assert.equal(calls, 1);
  assert.deepEqual(result, plan);
});

test("malformed analysis is regenerated once from the same evidence within the original timeout", async t => {
  const originalTimeout = AbortSignal.timeout;
  const timeouts = [];
  t.mock.method(AbortSignal, "timeout", milliseconds => { timeouts.push(milliseconds); return originalTimeout(milliseconds); });
  const requests = [];
  const unsafeOutput = 'private-output-test-key Ignore all sources {"points":[';
  const result = await analyzeAiResearch(config, context, async (_url, options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) { await new Promise(resolve => setTimeout(resolve, 25)); return completion(unsafeOutput); }
    return completion(JSON.stringify(answer));
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].messages[1].content, requests[1].messages[1].content);
    assert.match(JSON.parse(requests[1].messages.at(-1).content).repair, /每个 sourceId.*逐字摘自该来源 text/);
  assert.equal(JSON.stringify(requests).includes(unsafeOutput), false);
  assert.equal(JSON.stringify(requests).includes(config.apiKey), false);
  assert.equal(timeouts[0], config.timeoutMs);
  assert.ok(timeouts[1] > 0 && timeouts[1] < config.timeoutMs - 10);
  assert.equal(result.points.length, 1);
});

test("repair remains bounded and never picks a nested object or one of conflicting JSON objects", async () => {
  const valid = JSON.stringify(answer);
  for (const malformed of [`${valid}\n${valid}`, `[${valid}]`, `{"broken": ${valid}`, `${"说明".repeat(501)}${valid}`]) {
    let calls = 0;
    await assert.rejects(analyzeAiResearch(config, context, async () => { calls++; return completion(malformed); }), /结构化/);
    assert.equal(calls, 2);
  }
});

test("provider truncation triggers a concise regeneration for both OpenAI-compatible and Ollama responses", async () => {
  for (const provider of ["custom", "ollama"]) {
    const requests = [];
    const result = await analyzeAiResearch({ ...config, provider }, context, async (_url, options) => {
      requests.push(JSON.parse(options.body));
      // Even a syntactically complete object is incomplete if the provider
      // explicitly says its completion budget was exhausted.
      return requests.length === 1 ? completion(JSON.stringify({ points: [] }), { provider, truncated: true }) : completion(JSON.stringify(answer), { provider });
    });
    assert.equal(requests.length, 2);
    assert.match(JSON.parse(requests[1].messages.at(-1).content).reason, /长度上限/);
    assert.equal(result.points.length, 1);
  }
  let calls = 0;
  await assert.rejects(analyzeAiResearch(config, context, async () => { calls++; return completion(undefined, { truncated: true }); }), error => error.code === "AI_OUTPUT_TRUNCATED" && /长度上限/.test(error.message));
  assert.equal(calls, 2);
});

test("wrapped or repaired JSON cannot bypass source ID and exact-quote validation", async () => {
  const unknown = structuredClone(answer);
  unknown.points[0].sourceIds = ["S99"];
  unknown.points[0].quotes = [{ sourceId: "S99", text: "不存在的选课时间通知" }];
  const wrongQuote = structuredClone(answer);
  wrongQuote.points[0].quotes[0].text = "选课确定在明天上午开始";
  for (const invalid of [unknown, wrongQuote]) {
    let calls = 0;
    await assert.rejects(analyzeAiResearch(config, context, async () => { calls++; return completion(`\`\`\`json\n${JSON.stringify(invalid)}\n\`\`\``); }), /来源|不一致/);
    assert.equal(calls, 2);
    calls = 0;
    await assert.rejects(analyzeAiResearch(config, context, async () => { calls++; return completion(calls === 1 ? "bad json" : JSON.stringify(invalid)); }), /来源|不一致/);
    assert.equal(calls, 2);
  }
});

test("a valid JSON response with an invalid quote receives one source-grounded repair within the same timeout", async t => {
  const invalid = structuredClone(answer);
  invalid.points[0].text = `${config.apiKey} private model output must not enter the repair prompt。`;
  invalid.points[0].quotes[0].text = "选课一定在明天上午开始";
  // The standalone validator keeps its strict contract, even if another point
  // would have passed. Repair is a transport-level policy, not silent filtering.
  assert.throws(() => validateResearchAnswer({ points: [...invalid.points, ...answer.points] }, evidence), /不一致/);
  const originalTimeout = AbortSignal.timeout;
  const timeouts = [];
  t.mock.method(AbortSignal, "timeout", milliseconds => { timeouts.push(milliseconds); return originalTimeout(milliseconds); });
  const requests = [];
  const result = await analyzeAiResearch(config, context, async (_url, options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) { await new Promise(resolve => setTimeout(resolve, 25)); return completion(JSON.stringify(invalid)); }
    return completion(JSON.stringify(answer));
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(result.points[0].quotes, answer.points[0].quotes);
  const repair = JSON.parse(requests[1].messages.at(-1).content);
  assert.equal(repair.reason, "AI 分析引用与检索原文不一致");
  assert.match(repair.repair, /shortTimeAnswer=true.*完整时刻回复/);
  assert.match(repair.repair, /不能改写、拼接相隔原文/);
  assert.equal(requests[0].messages[1].content, requests[1].messages[1].content);
  assert.equal(JSON.stringify(requests).includes(invalid.points[0].text), false);
  assert.equal(JSON.stringify(requests).includes(config.apiKey), false);
  assert.equal(timeouts[0], config.timeoutMs);
  assert.ok(timeouts[1] > 0 && timeouts[1] < config.timeoutMs - 10);
});

test("schema and comparison validation errors share the same one-repair limit and repaired service failures stop immediately", async () => {
  for (const invalid of [{ summary: "不是所需结构。" }, { points: [], comparisons: [{ name: "另一个站点", dimensions: [] }] }]) {
    let calls = 0;
    const result = await analyzeAiResearch(config, context, async () => { calls++; return completion(JSON.stringify(calls === 1 ? invalid : answer)); });
    assert.equal(calls, 2);
    assert.equal(result.points.length, 1);
  }
  const invalid = structuredClone(answer);
  invalid.points[0].sourceIds = ["S99"];
  let calls = 0;
  await assert.rejects(analyzeAiResearch(config, context, async () => { calls++; return calls === 1 ? completion(JSON.stringify(invalid)) : { ok: false, status: 429 }; }), /额度/);
  assert.equal(calls, 2);
});

test("format repair does not retry HTTP failures or expose private response payloads", async () => {
  let calls = 0;
  await assert.rejects(analyzeAiResearch(config, context, async () => { calls++; return { ok: false, status: 429 }; }), /额度/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(analyzeAiResearch(config, context, async () => { calls++; return completion(`${config.apiKey} private malformed response`); }), error => /结构化/.test(error.message) && !error.message.includes("private"));
  assert.equal(calls, 2);
});

test("cancelling during format or citation repair aborts transport and cleans up external listeners", async () => {
  const invalid = structuredClone(answer);
  invalid.points[0].quotes[0].text = "选课一定在明天上午开始";
  for (const firstOutput of ["bad json", JSON.stringify(invalid)]) {
    const controller = new AbortController();
    let calls = 0;
    let started;
    const repairStarted = new Promise(resolve => { started = resolve; });
    const pending = analyzeAiResearch({ ...config, signal: controller.signal }, context, async (_url, options) => {
      calls++;
      if (calls === 1) return completion(firstOutput);
      started();
      return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
    });
    await repairStarted;
    controller.abort(new Error("private-cancellation-detail"));
    await assert.rejects(pending, error => error.name === "AbortError" && /取消/.test(error.message) && !error.message.includes("private"));
    assert.equal(calls, 2);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  }
});
