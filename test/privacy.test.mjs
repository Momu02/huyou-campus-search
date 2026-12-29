import test from "node:test";
import assert from "node:assert/strict";
import { redactAiText, minimizeAiEvidence } from "../lib/privacy.mjs";
import { generateAiAnswer, analyzeAiResearch, planAiResearch } from "../lib/ai.mjs";

const config = { enabled: true, provider: "custom", endpoint: "https://model.example.org/v1/chat/completions", model: "fixture", timeoutMs: 5000 };
const reply = "图书馆晚上十点闭馆，借书请联系 user@example.org。";
const context = () => ({ query: "图书馆闭馆时间 联系13800138000", school: "示例大学", evidence: {
  query: "图书馆闭馆时间", school: "示例大学", assessment: { reasons: [] }, sources: [{ id: "S1", type: "community", text: reply, answerText: reply,
    author: "不应外传的作者昵称", avatar: "https://media.example.org/private-avatar", url: "https://example.org/private-source-link",
    images: [{ url: "https://example.org/private-image" }], statements: [{ text: reply, author: "不应外传的回复昵称", time: "2026/12/28" }],
  }] },
});

function completion(value, inspect) {
  return async (_url, options) => {
    inspect(JSON.parse(options.body));
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(value) } }] }) };
  };
}

test("best-effort contact masking preserves numbers and dates needed for campus answers", () => {
  const text = redactAiText("2026/12/28：正反手20个，21:30闭馆；手机13800138000 邮箱user@example.org 学号：202612345 微信：fixture_123 证件110101199001011234");
  for (const value of ["13800138000", "user@example.org", "202612345", "fixture_123", "110101199001011234"]) assert.equal(text.includes(value), false);
  assert.match(text, /2026\/12\/28/);
  assert.match(text, /20个/);
  assert.match(text, /21:30/);
  assert.match(text, /已隐藏/);
});

test("AI evidence minimization leaves the original browser provenance intact", () => {
  const original = context().evidence;
  const copy = minimizeAiEvidence(original);
  assert.notEqual(copy, original);
  assert.equal(original.sources[0].author, "不应外传的作者昵称");
  assert.equal(original.sources[0].statements[0].author, "不应外传的回复昵称");
  assert.match(original.sources[0].text, /user@example.org/);
  for (const field of ["author", "avatar", "url", "images"]) assert.equal(Object.hasOwn(copy.sources[0], field), false);
  assert.equal(Object.hasOwn(copy.sources[0].statements[0], "author"), false);
  assert.equal(copy.sources[0].id, "S1");
});

test("both AI answer paths omit identity/media fields and validate quotes against the text actually sent", async () => {
  const redacted = redactAiText(reply);
  const quoted = { text: "该来源提到晚上十点闭馆。", sourceIds: ["S1"], quotes: [{ sourceId: "S1", text: "图书馆晚上十点闭馆" }] };
  const inspect = body => {
    const sent = JSON.stringify(body.messages);
    for (const privateValue of ["不应外传", "private-avatar", "private-source-link", "private-image", "13800138000", "user@example.org"]) assert.equal(sent.includes(privateValue), false, privateValue);
    assert.ok(sent.includes(redacted));
  };
  const legacy = await generateAiAnswer(config, context(), completion({ summary: "来源提到晚上十点闭馆。", points: [quoted] }, inspect));
  assert.ok(legacy.points.length > 0);
  const research = await analyzeAiResearch(config, context(), completion({ points: [quoted] }, inspect));
  assert.ok(research.points.length > 0);
  assert.equal(research.points[0].quotes[0].sourceId, "S1");
});

test("AI keyword planning also masks contact details from the original question", async () => {
  let called = false;
  await planAiResearch(config, { query: "图书馆闭馆，联系13800138000或user@example.org", school: "示例大学" }, completion({ intent: "查询图书馆闭馆时间", queries: [{ query: "图书馆", purpose: "查询开放安排" }], aspects: [] }, body => {
    called = true;
    const sent = JSON.stringify(body.messages);
    assert.equal(sent.includes("13800138000"), false);
    assert.equal(sent.includes("user@example.org"), false);
  }));
  assert.equal(called, true);
});
