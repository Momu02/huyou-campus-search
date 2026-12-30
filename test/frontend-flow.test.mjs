import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8").replace(/restoreUrl\(\);\s*renderRecent\(\);\s*void loadConfig\(\);\s*$/u, "");
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

// A small DOM fixture executes the real app handlers. It has no browser, network,
// real local storage or credentials, and deliberately does not implement HTML parsing.
function harness(fetcher = async () => Response.json({})) {
  const ids = new Map(), copied = [], historyCalls = [], windowEvents = new Map();
  let document;
  class Element {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.style = {}; this.attributes = new Map(); this.events = new Map();
      this.className = ""; this.hidden = false; this.open = false; this.value = ""; this.checked = false; this.disabled = false; this._text = "";
      this.classList = {
        contains: name => this.className.split(/\s+/u).includes(name),
        add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/u).filter(Boolean), ...names])].join(" "); },
        remove: (...names) => { this.className = this.className.split(/\s+/u).filter(name => !names.includes(name)).join(" "); },
        toggle: (name, forced) => { const enabled = forced ?? !this.classList.contains(name); if (enabled) this.classList.add(name); else this.classList.remove(name); return enabled; },
      };
    }
    set id(value) { this._id = value; ids.set(value, this); }
    get id() { return this._id || ""; }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(""); }
    get childElementCount() { return this.children.filter(child => child.tagName !== "#TEXT").length; }
    get firstElementChild() { return this.children.find(child => child.tagName !== "#TEXT") || null; }
    get lastElementChild() { return [...this.children].reverse().find(child => child.tagName !== "#TEXT") || null; }
    append(...children) { for (let child of children) { if (typeof child === "string") child = document.createTextNode(child); child.parentElement = this; this.children.push(child); } }
    replaceChildren(...children) { this.children = []; this._text = ""; this.append(...children); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); if (name === "id") this.id = value; }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    addEventListener(name, callback) { if (!this.events.has(name)) this.events.set(name, []); this.events.get(name).push(callback); }
    async emit(name, event = {}) { await Promise.all((this.events.get(name) || []).map(callback => callback({ preventDefault() {}, target: this, ...event }))); }
    matches(selector) {
      const tag = selector.match(/^[A-Za-z]+/u)?.[0];
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      for (const match of selector.matchAll(/\.([A-Za-z0-9_-]+)/gu)) if (!this.classList.contains(match[1])) return false;
      for (const match of selector.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/gu)) {
        const value = match[1] === "open" ? this.open ? "" : null : match[1].startsWith("data-") ? this.dataset[match[1].slice(5).replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase())] ?? null : this.getAttribute(match[1]);
        if (value === null || (match[2] !== undefined && value !== match[2])) return false;
      }
      return true;
    }
    querySelectorAll(selector) {
      const selectors = selector.split(",").map(value => value.trim()), result = [];
      const visit = parent => { for (const child of parent.children) { if (selectors.some(value => child.matches(value))) result.push(child); visit(child); } };
      visit(this); return result;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() { this.focused = true; }
    scrollIntoView() { this.scrolled = true; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    reportValidity() { return true; }
  }
  document = { createElement: tag => new Element(tag), createTextNode: text => { const result = new Element("#text"); result.textContent = text; return result; }, getElementById: id => ids.get(id) || null, querySelectorAll: () => [] };
  document.body = new Element("body");
  for (const match of html.matchAll(/<([a-z][a-z0-9]*)\b[^>]*\bid="([^"]+)"[^>]*>/giu)) { const element = new Element(match[1]); element.id = match[2]; document.body.append(element); }
  ids.get("searchButton").append(new Element("span"));
  for (let index = 0; index < 3; index++) ids.get("researchSteps").append(new Element("li"));
  ids.get("searchType").value = "8";
  const location = { pathname: "/", search: "", hash: "" };
  const changeLocation = target => { const parsed = new URL(target, "http://127.0.0.1/"); Object.assign(location, { pathname: parsed.pathname, search: parsed.search, hash: parsed.hash }); historyCalls.push(target); };
  const timers = new Set();
  const context = vm.createContext({
    document, location, history: { state: {}, pushState: (_state, _title, target) => changeLocation(target), replaceState: (_state, _title, target) => changeLocation(target) },
    window: { scrollX: 0, scrollY: 0, scrollTo() {}, addEventListener(name, handler) { windowEvents.set(name, handler); } },
    navigator: { clipboard: { writeText: async text => copied.push(text) } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: fetcher, URL, URLSearchParams, AbortController, DOMException, Intl, console,
    setTimeout: (callback, milliseconds) => { const timer = setTimeout(callback, milliseconds === 750 ? 0 : milliseconds); timer.unref(); timers.add(timer); return timer; },
    clearTimeout: timer => { timers.delete(timer); clearTimeout(timer); },
  });
  vm.runInContext(`${app}\nglobalThis.api = { state, renderResults, renderResearchProcess, pollResearch, rememberInputs, aiSettingsDraft, applyPublicConfig, openSettings, submitAiSettings, runSearch, currentFields, restoreUrl, openAiSetup };`, context);
  return { api: context.api, ids, copied, historyCalls, location, windowEvents, cleanup: () => { for (const timer of timers) clearTimeout(timer); } };
}

const source = (overrides = {}) => ({
  id: "S1", feedId: "one", author: "同学甲", kind: "评论", origin: "community", text: "快递站8点就下班了。", context: "快递站几点关门？",
  time: "2026/09/10", url: "https://hy.sns.sohu.com/?feedDetail=one", confidence: { score: 82, level: "high", label: "较高", reasons: ["直接回答问题", "保留了原帖上下文"] }, ...overrides,
});
const contextFields = { school: "测试大学", query: "快递站几点关门", type: "8", page: 1, circleId: "123", circleName: "测试树洞", mode: "research" };

function result(analysisStatus = "failed") {
  const point = { text: source().text, sourceIds: ["S1"] };
  return {
    circle: { circleId: "123", name: "测试树洞", url: "https://hy.sns.sohu.com/circle/123" }, query: contextFields.query, page: 1, items: [],
    evidence: { sources: [source()], assessment: { level: "caution", label: "待核实", reasons: [], communityCount: 1 } },
    answer: { mode: "research", fallback: true, answerOrigin: "ranked-sources", analysisStatus, summary: "这是按证据排序的来源摘录。", lead: point, points: [point], gaps: ["仍缺少当前学期官方安排"], comparisons: [], conflicts: [], followUps: [], analysisError: analysisStatus === "failed" ? "Mock HTTP 503" : "" },
    research: { analysisStatus, uniqueItemCount: 3, searches: [{ query: "快递", pages: 1, loadedCount: 3 }], plan: { intent: "营业时间", queries: [{ query: "快递" }] } },
  };
}

function keywordResult() {
  const value = result();
  delete value.research;
  value.answer = { mode: "local", summary: "社区原帖", points: [] };
  return value;
}

function fillSearch(fixture, query = contextFields.query) {
  fixture.ids.get("school").value = contextFields.school;
  fixture.ids.get("query").value = query;
  fixture.ids.get("keywordMode").checked = true;
  fixture.ids.get("aiEnabled").checked = false;
}

test("unavailable AI falls back to a real free search without opening help or login dialogs", async () => {
  const calls = [], fixture = harness(async url => { calls.push(url); return Response.json(keywordResult()); });
  try {
    fillSearch(fixture);
    fixture.api.state.config = { ai: { enabled: false }, account: { enabled: true, user: null } };
    fixture.ids.get("aiEnabled").checked = true;
    fixture.ids.get("keywordMode").checked = false;
    await fixture.api.runSearch(contextFields);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^\/api\/search\?/u);
    assert.equal(fixture.ids.get("aiEnabled").checked, false);
    assert.equal(fixture.ids.get("keywordMode").checked, true);
    assert.equal(fixture.ids.get("resultSection").hidden, false);
    assert.equal(fixture.ids.get("aiSetupNotice").hidden, false);
    assert.equal(fixture.ids.get("aiSetupTitle").textContent, "已切换免费搜索");
    assert.equal(fixture.ids.get("settingsDialog").open, false);
    assert.equal(fixture.ids.get("accountDialog")?.open || false, false);
  } finally { fixture.cleanup(); }
});

test("editing and a failed replacement search preserve readable previous results with an explicit retry", async () => {
  const fixture = harness(async () => Response.json({ error: "模拟服务暂不可用" }, { status: 503 }));
  try {
    fillSearch(fixture);
    const original = keywordResult();
    fixture.api.renderResults(original, { ...contextFields, mode: "keyword" });
    fixture.api.rememberInputs();
    fixture.ids.get("query").value = "图书馆几点闭馆";
    await fixture.ids.get("query").emit("input");
    assert.equal(fixture.api.state.data, original);
    assert.equal(fixture.ids.get("resultStaleNotice").hidden, false);
    await fixture.api.runSearch(fixture.api.currentFields());
    assert.equal(fixture.api.state.data, original);
    assert.equal(fixture.ids.get("resultSection").hidden, false);
    assert.match(fixture.ids.get("message").textContent, /模拟服务暂不可用/u);
    assert.equal(fixture.ids.get("searchErrorActions").hidden, false);
    assert.equal(fixture.ids.get("searchButton").disabled, false);
  } finally { fixture.cleanup(); }
});

test("a chosen circle is retained for later queries in the same school and discarded for a different school", () => {
  const fixture = harness();
  try {
    fillSearch(fixture);
    fixture.api.renderResults(keywordResult(), { ...contextFields, mode: "keyword" });
    fixture.ids.get("query").value = "选课时间";
    assert.equal(fixture.api.currentFields().circleId, "123");
    fixture.ids.get("school").value = "另一所示例大学";
    assert.equal(fixture.api.currentFields().circleId, "");
    assert.equal(fixture.api.currentFields().circleName, "");
  } finally { fixture.cleanup(); }
});

test("saved keyword URLs search automatically while AI URLs never automatically consume model quota", async () => {
  const calls = [], fixture = harness(async url => { calls.push(url); return Response.json(keywordResult()); });
  try {
    fixture.location.search = "?school=测试大学&q=图书馆&mode=keyword&circleId=123";
    fixture.api.restoreUrl();
    await new Promise(setImmediate);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^\/api\/search\?/u);
    fixture.location.search = "?school=测试大学&q=图书馆&mode=research&circleId=123";
    fixture.api.restoreUrl();
    await new Promise(setImmediate);
    assert.equal(calls.length, 1);
    assert.match(fixture.ids.get("message").textContent, /问题已恢复/u);
  } finally { fixture.cleanup(); }
});

test("a changed question cannot be submitted by a late AI configuration response", async () => {
  const calls = [];
  let release;
  const fixture = harness(async url => {
    calls.push(url);
    if (url === "/api/config") return new Promise(resolve => { release = () => resolve(Response.json({ ai: { enabled: false } })); });
    return Response.json(keywordResult());
  });
  try {
    fillSearch(fixture);
    fixture.ids.get("aiEnabled").checked = true;
    const pending = fixture.api.runSearch(contextFields);
    fixture.ids.get("query").value = "修改后的另一个问题";
    await fixture.ids.get("query").emit("input");
    release();
    await pending;
    assert.deepEqual(calls, ["/api/config"]);
    assert.equal(fixture.ids.get("searchButton").disabled, false);
  } finally { fixture.cleanup(); }
});



test("configured AI still starts the research job and renders its final answer", async () => {
  const calls = [];
  const complete = keywordResult();
  complete.research = { analysisStatus: "complete", uniqueItemCount: 1, searches: [], plan: {} };
  const fixture = harness(async (url, options) => {
    calls.push({ url, options });
    if (url === "/api/research") return Response.json({ jobId: "fixture-research" });
    if (url.startsWith("/api/research?")) return Response.json({ jobId: "fixture-research", status: "complete", result: complete });
    throw new Error("Unexpected request in AI flow fixture");
  });
  try {
    fillSearch(fixture);
    fixture.api.state.config = { ai: { enabled: true, managed: false, localSettings: true }, account: { enabled: false } };
    fixture.ids.get("aiEnabled").checked = true;
    fixture.ids.get("keywordMode").checked = false;
    fixture.api.applyPublicConfig(fixture.api.state.config);
    if (fixture.ids.has("aiConsent")) { assert.equal(fixture.ids.get("aiConsentRow").hidden, false); fixture.ids.get("aiConsent").checked = true; }
    await fixture.api.runSearch(contextFields);
    assert.equal(calls[0].url, "/api/research");
    assert.equal(calls[1].url, "/api/research?jobId=fixture-research");
    assert.equal(fixture.api.state.data.research.analysisStatus, "complete");
    assert.equal(fixture.api.state.data.answer.summary, complete.answer.summary);
    assert.equal(fixture.ids.get("resultSection").hidden, false);
    assert.equal(fixture.ids.get("searchButton").disabled, false);
    assert.equal(fixture.ids.get("settingsDialog").open, false);
  } finally { fixture.cleanup(); }
});


test("help is shown inline and never blocks the search form", async () => {
  const fixture = harness();
  try {
    fixture.ids.get("searchHelpSection").hidden = true;
    await fixture.ids.get("settingsButton").emit("click");
    assert.equal(fixture.ids.get("searchHelpSection").hidden, false);
    assert.equal(fixture.ids.get("settingsDialog").open, false);
    assert.equal(fixture.ids.get("searchButton").disabled, false);
    await fixture.ids.get("settingsButton").emit("click");
    assert.equal(fixture.ids.get("searchHelpSection").hidden, true);
  } finally { fixture.cleanup(); }
});
