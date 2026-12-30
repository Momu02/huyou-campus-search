import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const root = fileURLToPath(new URL("..", import.meta.url));
const instances = [];
let directory, local, production, upstream;

async function start(name, extra = {}, bootstrap = "await import('./server.mjs')") {
  const listener = net.createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const child = spawn(process.execPath, ["--input-type=module", "-e", bootstrap], {
    cwd: root,
    env: { ...process.env, APP_ENV: "development", HOST: "127.0.0.1", PORT: String(port),
      AI_PROVIDER: "off", AI_CONFIG_MANAGED: "false", AI_CONFIG_PATH: join(directory, name + ".json"),
      HUYOU_APP_KEY: "", ...extra },
    stdio: ["ignore", "pipe", "pipe"],
  });
  instances.push(child);
  await Promise.race([
    once(child.stdout, "data"),
    once(child, "exit").then(() => { throw new Error("Public server did not start"); }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("Startup timed out")), 6000); timer.unref(); }),
  ]);
  return `http://127.0.0.1:${port}`;
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "campus-public-test-"));
  local = await start("local");
  production = await start("production", { APP_ENV: "production", AI_PROVIDER: "custom", AI_MODEL: "fixture-model",
    AI_ENDPOINT: "https://model.example.org/v1/chat/completions", AI_API_KEY: "fixture-private-key-do-not-return",
    AI_HEADERS_JSON: '{"X-Fixture-Key":"fixture-private-header-do-not-return"}' });
  upstream = await start("upstream", { HUYOU_APP_KEY: "fixture-upstream-key", HUYOU_APP_ID: "123456", HUYOU_APP_KEY_VERSION: "test", HUYOU_PLATFORM_APP_ID: "123" }, `
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      if (url.hostname !== 'cs-ol.sns.sohu.com' || url.pathname !== '/circle/search/feed/v22') throw new Error('No external networking allowed in fixtures');
      return Response.json({ status: 100000, data: { feedList: [
        { feedId: 'fixture-post', userName: '虚构样例', content: '图书馆晚上十点闭馆，节假日请查看公告。', score: Date.now() - 1000 },
        { feedId: 'fixture-question', content: '图书馆几点闭馆呀？', score: Date.now() - 1000 }
      ], pageInfo: { hasMore: false, totalCount: 2, pageIndex: 1 } } });
    };
    await import('./server.mjs');
  `);
});

after(async () => {
  await Promise.all(instances.map(async child => {
    if (child.exitCode === null) { const done = once(child, "exit"); child.kill(); await done; }
  }));
  await rm(directory, { recursive: true, force: true });
});

function post(base, route, data, headers = {}) {
  return fetch(base + route, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(data) });
}

test("HTML uses the content hash of each CSS and script so shared caches cannot mix releases", async () => {
  const response = await fetch(local);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const assets = [...(await response.text()).matchAll(/(?:href|src)="(\/[\w-]+\.(?:css|js))\?v=([a-f0-9]{16})"/gu)];
  assert.ok(assets.some(match => match[1] === "/style.css"));
  assert.ok(assets.some(match => match[1] === "/app.js"));
  for (const [, pathname, version] of assets) {
    const asset = await fetch(`${local}${pathname}?v=${version}`);
    assert.equal(asset.status, 200);
    assert.equal(createHash("sha256").update(Buffer.from(await asset.arrayBuffer())).digest("hex").slice(0, 16), version);
  }
});

test("fresh public install offers an offline demo and clear upstream setup without creating an account", async () => {
  const config = await (await fetch(local + "/api/config")).json();
  assert.equal(config.ai.enabled, false);
  assert.equal(config.ai.localSettings, true);
  assert.equal(config.upstream.configured, false);
  assert.equal(config.demoAvailable, true);
  assert.equal(Object.hasOwn(config, "account"), false);
  const result = await (await fetch(local + "/api/search?demo=1&q=图书馆&school=示例大学")).json();
  assert.equal(result.demo, true);
  assert.equal(result.items.length, 3);
  assert.ok(result.answer.points.length > 0);
  assert.ok(result.evidence.sources.length > 0);
  const missing = await fetch(local + "/api/circles?school=示例大学");
  assert.equal(missing.status, 503);
  assert.match((await missing.json()).error, /配置|HUYOU/);
});

test("configured school-content search works anonymously with cited sources and no membership gates", async () => {
  const response = await fetch(upstream + "/api/search?circleId=12345&circleName=示例校园圈&school=示例大学&q=图书馆闭馆");
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.ok(data.items.length > 0);
  assert.ok(data.evidence.sources.length > 0);
  assert.ok(data.answer.points.length > 0);
  assert.equal(response.headers.get("set-cookie"), null);
});

test("private edition's accounts, admin pages, payments and statistics are absent", async () => {
  for (const route of ["/admin.html", "/account.js", "/api/account/me", "/api/account/config", "/api/admin/users", "/api/admin/ai/config", "/api/stats", "/api/legal"]) {
    assert.equal((await fetch(local + route)).status, 404, route);
  }
  for (const route of ["/.env", "/data/knowledge.json", "/data/ai-config.local.json", "/.git/config", "/server.mjs"]) {
    assert.equal((await fetch(local + route)).status, 404, route);
  }
});

test("profile-directory search is rejected even when called directly", async () => {
  assert.equal((await fetch(upstream + "/api/search?circleId=12345&q=同学&type=3")).status, 400);
});

test("AI data transmission requires explicit consent at the server boundary", async () => {
  for (const route of ["/api/answer", "/api/research", "/api/research/retry"]) {
    const response = await post(local, route, { query: "图书馆几点闭馆", school: "示例大学", searchId: "unused", jobId: "unused" });
    assert.equal(response.status, 403, route);
    assert.equal((await response.json()).code, "AI_CONSENT_REQUIRED");
  }
  const result = await (await fetch(local + "/api/search?demo=1&q=图书馆")).json();
  const answer = await post(local, "/api/answer", { searchId: result.searchId, aiConsent: true });
  assert.equal(answer.status, 200);
  assert.equal((await answer.json()).answer.mode, "local");
});

test("production exposes safe model metadata and prevents changing or testing shared credentials", async () => {
  for (const route of ["/api/config", "/api/ai/config"]) {
    const response = await fetch(production + route);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(text.includes("fixture-private-key"), false);
    assert.equal(text.includes("fixture-private-header"), false);
    assert.equal(text.includes("model.example.org"), false);
    const metadata = JSON.parse(text);
    assert.equal((metadata.ai || metadata).localSettings, false);
  }
  for (const route of ["/api/ai/config", "/api/ai/test"]) {
    const response = await post(production, route, { provider: "custom", endpoint: "http://127.0.0.1:1", model: "fixture" });
    assert.equal(response.status, 403);
  }
});

test("cross-origin pages and a non-local Host cannot access local editable configuration", async () => {
  const cross = await post(local, "/api/ai/config", { provider: "off" }, { Origin: "https://untrusted.example.org" });
  assert.equal(cross.status, 403);
  const crossSite = await post(local, "/api/research", { aiConsent: true }, { "Sec-Fetch-Site": "cross-site" });
  assert.equal(crossSite.status, 403);
  const response = await new Promise((resolve, reject) => {
    const req = http.request(local + "/api/ai/config", { method: "POST", headers: { Host: "untrusted.example.org", "Content-Type": "application/json" } }, res => {
      res.resume(); res.on("end", () => resolve(res));
    });
    req.on("error", reject); req.end('{"provider":"off"}');
  });
  assert.equal(response.statusCode, 403);
});

test("response policy suppresses referrer leakage and active untrusted embeds", async () => {
  const response = await fetch(local + "/");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(response.headers.get("content-security-policy"), /script-src 'self'/);
});
