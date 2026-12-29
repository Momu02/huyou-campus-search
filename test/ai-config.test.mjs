import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { getAiConfig, publicAiConfig, editableAiConfig, normalizeAiSettings, loadAiSettings, saveAiSettings } from "../lib/config.mjs";
import { generateAiAnswer } from "../lib/ai.mjs";

const endpoint = "http://127.0.0.1:12345/v1/chat/completions";
const draft = overrides => ({ provider: "custom", endpoint, model: "test-model", timeoutMs: 3000, ...overrides });
const evidence = { sources: [{ id: "S1", text: "图书馆开放时间以当日公告为准。" }], assessment: { reasons: [] } };
const answer = { points: [{ text: "请核对图书馆当日公告。", sourceIds: ["S1"], quotes: [{ sourceId: "S1", text: "开放时间以当日公告为准" }] }], caveats: [] };

test("editable configuration returns credential flags without stored secrets", () => {
  const config = normalizeAiSettings(draft({ apiKey: "private-api-key", headers: [{ name: "X-Access-Token", value: "private-header-token" }] }));
  const metadata = editableAiConfig(config);
  assert.equal(metadata.hasApiKey, true);
  assert.deepEqual(metadata.headers, [{ name: "X-Access-Token", hasValue: true }]);
  assert.equal(metadata.endpoint, endpoint);
  assert.equal(Object.hasOwn(publicAiConfig(config), "endpoint"), false);
  for (const view of [metadata, publicAiConfig(config)]) {
    assert.equal(JSON.stringify(view).includes("private-api-key"), false);
    assert.equal(JSON.stringify(view).includes("private-header-token"), false);
  }
});

test("credentials can be retained only for the same provider and destination", () => {
  const config = normalizeAiSettings(draft({ apiKey: "private-api-key", headers: [{ name: "X-Access-Token", value: "private-header-token" }] }));
  const retained = normalizeAiSettings(draft({ model: "another-model", headers: [{ name: "x-access-token", keep: true }] }), config);
  assert.equal(retained.apiKey, "private-api-key");
  assert.deepEqual(retained.headers, [{ name: "x-access-token", value: "private-header-token" }]);
  assert.equal(normalizeAiSettings(draft({ clearApiKey: true }), config).apiKey, "");
  assert.deepEqual(normalizeAiSettings(draft({ headers: [] }), config).headers, []);
  const changed = draft({ endpoint: "http://127.0.0.1:12346/v1/chat/completions" });
  assert.equal(normalizeAiSettings(changed, config).apiKey, "");
  assert.throws(() => normalizeAiSettings({ ...changed, headers: [{ name: "X-Access-Token", keep: true }] }, config), error => error.status === 400);
  assert.equal(normalizeAiSettings({ ...draft(), provider: "ollama" }, config).apiKey, "");
});

test("AI destinations and timeout values reject invalid requests before any connection", () => {
  for (const invalid of [
    { provider: "unknown" }, { endpoint: "file:///etc/passwd" }, { endpoint: "javascript:alert(1)" },
    { endpoint: "https://username:password@example.test/v1/chat/completions" },
    { endpoint: "https://example.test/v1#fragment" }, { endpoint: "https://example.test/a\r\nX-Injected:yes" },
    { timeoutMs: 999 }, { timeoutMs: 180001 }, { timeoutMs: "3000" }, { model: "" },
  ]) assert.throws(() => normalizeAiSettings(draft(invalid)), error => error.status === 400);
  assert.equal(normalizeAiSettings({ provider: "off" }).enabled, false);
  assert.equal(normalizeAiSettings(draft({ timeoutMs: 1000 })).timeoutMs, 1000);
  assert.equal(normalizeAiSettings(draft({ timeoutMs: 60000 })).timeoutMs, 60000);
  assert.equal(normalizeAiSettings(draft({ timeoutMs: 180000 })).timeoutMs, 180000);
  assert.equal(getAiConfig({ AI_TIMEOUT_MS: "180000" }).timeoutMs, 180000);
  assert.equal(getAiConfig({ AI_TIMEOUT_MS: "999999" }).timeoutMs, 180000);
});

test("custom headers reject injection, duplicate names and transport-managed headers", () => {
  const invalidHeaders = [
    [{ name: "X-Test\r\nX-Injected", value: "no" }],
    [{ name: "X-Test", value: "safe\r\nX-Injected: yes" }],
    [{ name: "X-Test", value: "safe\u0000unsafe" }],
    [{ name: "Authorization", value: "one" }, { name: "authorization", value: "two" }],
    ...["Host", "Connection", "Content-Length", "Transfer-Encoding", "Upgrade", "Expect", "Trailer", "TE", "Proxy-Connection"].map(name => [{ name, value: "invalid" }]),
    Array.from({ length: 21 }, (_, index) => ({ name: `X-${index}`, value: "too-many" })),
  ];
  for (const headers of invalidHeaders) assert.throws(() => normalizeAiSettings(draft({ headers })), error => error.status === 400);
  const authorization = normalizeAiSettings({ provider: "groq", headers: [{ name: "Authorization", value: "Basic custom-value" }] });
  assert.equal(authorization.enabled, true);
});

test("AI settings persist in a dedicated file and malformed files fall back without partial writes", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "campus-ai-config-unit-"));
  const filename = path.join(directory, "nested", "settings.json");
  try {
    const fallback = getAiConfig({});
    assert.equal(loadAiSettings(filename, fallback), fallback);
    const config = normalizeAiSettings(draft({ apiKey: "persisted-key", headers: [{ name: "X-Test", value: "persisted-header" }] }));
    saveAiSettings(filename, config);
    assert.deepEqual(loadAiSettings(filename, fallback), config);
    assert.deepEqual(fs.readdirSync(path.dirname(filename)), ["settings.json"]);
    fs.writeFileSync(filename, "not valid JSON");
    assert.equal(loadAiSettings(filename, fallback), fallback);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("custom requests transmit configured headers and a custom Authorization overrides the API key", async () => {
  const config = normalizeAiSettings(draft({ apiKey: "default-key", headers: [{ name: "X-Project", value: "campus" }, { name: "authorization", value: "Basic custom-auth" }] }));
  let sent;
  const result = await generateAiAnswer(config, { query: "图书馆", school: "示例大学", evidence }, async (url, options) => {
    sent = { url, headers: new Headers(options.headers), body: JSON.parse(options.body) };
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(answer) } }] }) };
  });
  assert.equal(result.provider, "custom");
  assert.equal(sent.url, endpoint);
  assert.equal(sent.headers.get("authorization"), "Basic custom-auth");
  assert.equal(sent.headers.get("x-project"), "campus");
  assert.equal(sent.body.model, "test-model");
  assert.equal(JSON.stringify(sent.body).includes("default-key"), false);
  assert.equal(JSON.stringify(sent.body).includes("custom-auth"), false);
  await generateAiAnswer(normalizeAiSettings(draft()), { evidence }, async (_url, options) => {
    assert.equal(new Headers(options.headers).has("authorization"), false);
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(answer) } }] }) };
  });
});

test("workflow environment supports custom endpoints and headers through the existing settings validation", () => {
  const env = { AI_PROVIDER: "custom", AI_ENDPOINT: endpoint, AI_MODEL: "workflow-model", AI_API_KEY: "workflow-secret", AI_TIMEOUT_MS: "180000", AI_HEADERS_JSON: JSON.stringify({ "X-Project": "private-header-value", Authorization: "Bearer private-authorization" }), AI_CONFIG_MANAGED: "true" };
  const config = getAiConfig(env);
  assert.equal(config.managed, true);
  assert.equal(config.endpoint, endpoint);
  assert.equal(config.model, "workflow-model");
  assert.equal(config.timeoutMs, 180000);
  assert.equal(config.apiKey, "workflow-secret");
  assert.deepEqual(config.headers, [{ name: "X-Project", value: "private-header-value" }, { name: "Authorization", value: "Bearer private-authorization" }]);
  assert.deepEqual(getAiConfig({ ...env, AI_HEADERS_JSON: JSON.stringify(config.headers) }).headers, config.headers);
  for (const publicView of [publicAiConfig(config), editableAiConfig(config)]) {
    for (const secret of ["workflow-secret", "private-header-value", "private-authorization"]) assert.equal(JSON.stringify(publicView).includes(secret), false);
  }
  assert.equal(Object.hasOwn(publicAiConfig(config), "endpoint"), false);
  assert.equal(getAiConfig({ APP_ENV: "production", AI_CONFIG_MANAGED: "false" }).managed, true);
});

test("malformed workflow headers fail without exposing their contents and keep header injection protections", () => {
  const base = { AI_PROVIDER: "custom", AI_ENDPOINT: endpoint, AI_MODEL: "workflow-model" };
  for (const raw of ['{"X-Key":"do-not-expose"', '"do-not-expose"', 'null', '42']) {
    assert.throws(() => getAiConfig({ ...base, AI_HEADERS_JSON: raw }), error => error.status === 400 && !error.message.includes("do-not-expose"));
  }
  for (const headers of [{ "X-Key": 12 }, { Host: "do-not-expose" }, { "X-Key": "do-not-expose\r\nInjected: yes" }, [{ name: "Authorization", value: "first" }, { name: "authorization", value: "second" }]]) {
    assert.throws(() => getAiConfig({ ...base, AI_HEADERS_JSON: JSON.stringify(headers) }), error => error.status === 400 && !error.message.includes("do-not-expose"));
  }
  assert.throws(() => getAiConfig({ ...base, AI_ENDPOINT: "file:///private", AI_HEADERS_JSON: "{}" }), error => error.status === 400);
});

test("managed deployment configuration ignores persisted local overrides while local development keeps them", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "campus-managed-config-unit-"));
  const filename = path.join(directory, "settings.json");
  try {
    const local = normalizeAiSettings(draft({ model: "local-only", apiKey: "local-key" }));
    saveAiSettings(filename, local);
    const env = { AI_PROVIDER: "custom", AI_ENDPOINT: endpoint, AI_MODEL: "workflow-model", AI_CONFIG_MANAGED: "true" };
    const managed = getAiConfig(env);
    assert.equal(loadAiSettings(filename, managed), managed);
    assert.equal(loadAiSettings(filename, getAiConfig({})).model, "local-only");
    assert.equal(loadAiSettings(filename, getAiConfig({ APP_ENV: "production" })).provider, "off");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
