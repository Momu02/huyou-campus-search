import test from "node:test";
import assert from "node:assert/strict";
import { runResearch, RESEARCH_LIMITS } from "../lib/research.mjs";
import { planFuzzyQueries } from "../lib/query.mjs";
import { buildResearchEvidence } from "../lib/answer-engine.mjs";

const question = "快递站几点关门";
const direction = query => ({ query, purpose: "补充相关信息" });
const answer = { mode: "research", sourceCount: 0, points: [], comparisons: [], gaps: [] };

function setup(overrides = {}) {
  const calls = [], updates = [];
  let evidenceInput;
  return {
    calls, updates, get evidenceInput() { return evidenceInput; },
    options: {
      config: { timeoutMs: 5000 }, query: question, school: "测试大学", circle: { circleId: "123", name: "测试树洞" },
      planner: async () => ({ intent: "核对快递站营业时间", queries: [direction("快递站"), direction("驿站")] }),
      fuzzyPlanner: () => ({ queries: [] }),
      search: async (circleId, query, page, searchType) => {
        calls.push({ circleId, query, page, searchType });
        return { items: [{ feedId: query, content: `${query}的营业情况以现场说明为准。` }], pageInfo: { hasMore: false, totalCount: 1 } };
      },
      update: entry => updates.push(entry),
      evidenceBuilder: input => { evidenceInput = input; return { sources: [], coverage: {} }; },
      analyzer: async () => answer,
      ...overrides,
    },
  };
}

test("short original questions are really searched alongside AI terms within six directions", async () => {
  const fixture = setup({ planner: async () => ({ intent: "核对营业时间", queries: Array.from({ length: 6 }, (_, index) => direction(`别称${index + 1}`)) }) });
  fixture.options.search = async (circleId, query, page) => {
    fixture.calls.push({ circleId, query, page });
    return { items: [{ feedId: "shared", commentId: "reply", content: "晚上八点关门。" }], pageInfo: { hasMore: false, totalCount: 200 } };
  };
  const result = await runResearch(fixture.options);
  assert.deepEqual(result.research.plan.queries.map(({ query }) => query), [question, "别称1", "别称2", "别称3", "别称4", "别称5"]);
  assert.equal(fixture.calls[0].query, question);
  assert.equal(fixture.calls.length, 6);
  assert.ok(fixture.calls.every(({ circleId, page }) => circleId === "123" && page === 1));
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.items[0].matchedQueries, fixture.calls.map(({ query }) => query));
  assert.equal(fixture.evidenceInput.items, result.items);
  assert.deepEqual(fixture.evidenceInput.relatedQueries, result.research.plan.queries.map(({ query }) => query));
  assert.equal(result.pageInfo.totalCount, null, "overlapping platform counts are never summed");
  assert.equal(result.coverage.totalCount, null);
  assert.match(result.research.notes.join(" "), /未展开所有主帖回复.*不代表帖内没有答案/);
});

test("original lookup is deduplicated and long questions are not truncated into invented keywords", async () => {
  const duplicated = setup({ query: `  ${question}  `, planner: async () => ({ intent: "营业时间", queries: [direction(question), direction("快递站")] }) });
  const first = await runResearch(duplicated.options);
  assert.deepEqual(first.research.plan.queries.map(({ query }) => query), [question, "快递站"]);
  assert.equal(duplicated.calls.filter(({ query }) => query === question).length, 1);

  const longQuestion = `${question}${"我想核实具体规则".repeat(8)}`;
  const long = setup({ query: longQuestion });
  const second = await runResearch(long.options);
  assert.deepEqual(second.research.plan.queries.map(({ query }) => query), ["快递站", "驿站"]);
  assert.ok(long.calls.every(({ query }) => query !== longQuestion && query !== longQuestion.slice(0, 40)));
});

test("unused request budget fairly extends live directions to four pages without exceeding 240 fetched items", async () => {
  const fixture = setup();
  fixture.options.search = async (circleId, query, page, searchType) => {
    fixture.calls.push({ circleId, query, page, searchType });
    return { items: Array.from({ length: 20 }, (_, index) => ({ feedId: `${query}-${page}-${index}`, content: "真实平台返回的内容。" })), pageInfo: { hasMore: true, totalCount: 500 } };
  };
  const result = await runResearch(fixture.options);
  assert.equal(fixture.calls.length, RESEARCH_LIMITS.requests);
  assert.equal(result.research.requestCount, 12);
  assert.equal(result.research.fetchedCount, 240);
  assert.equal(result.items.length, RESEARCH_LIMITS.items);
  for (const query of [question, "快递站", "驿站"]) assert.deepEqual(fixture.calls.filter(entry => entry.query === query).map(({ page }) => page), [1, 2, 3, 4]);
  assert.ok(fixture.updates.some(({ stageLabel }) => stageLabel.startsWith("正在补充检索")));
  assert.ok(fixture.updates.every(({ progress }) => progress.completedQueries >= 0 && progress.completedQueries <= progress.totalQueries && progress.loadedCount <= 240 && (progress.requestCount || 0) <= 12));
  assert.equal(fixture.updates.at(-1).status, "analyzing");
  assert.equal(fixture.updates.at(-1).progress.completedQueries, 3);
  assert.match(result.research.notes.join(" "), /最多读取 4 页.*最多 12 次请求/);
  assert.equal(result.research.limited, true);
});

test("six directions share the same twelve-request budget instead of each getting four pages", async () => {
  const fixture = setup({ planner: async () => ({ intent: "营业时间", queries: Array.from({ length: 6 }, (_, index) => direction(`别称${index + 1}`)) }) });
  fixture.options.search = async (circleId, query, page) => {
    fixture.calls.push({ query, page });
    return { items: [{ feedId: `${query}-${page}` }], pageInfo: { hasMore: true } };
  };
  const result = await runResearch(fixture.options);
  assert.equal(fixture.calls.length, 12);
  assert.equal(result.research.searches.length, 6);
  assert.ok(result.research.searches.every(({ pages }) => pages === 2));
});

test("empty, repeated or failed pages do not trigger useless supplemental requests", async () => {
  const fixture = setup();
  fixture.options.search = async (circleId, query, page) => {
    fixture.calls.push({ query, page });
    if (query === question) return { items: [], pageInfo: { hasMore: true } };
    if (query === "驿站" && page === 2) throw new Error("临时失败");
    return { items: [{ feedId: query }], pageInfo: { hasMore: true } };
  };
  const result = await runResearch(fixture.options);
  assert.equal(fixture.calls.length, 5);
  assert.ok(fixture.calls.every(({ page }) => page <= 2));
  assert.equal(result.research.searches.find(({ query }) => query === "驿站").state, "partial");
  assert.equal(result.research.searches.find(({ query }) => query === "驿站").pages, 1);
  assert.equal(result.items.length, 2);
  assert.match(result.warning, /部分方向检索失败/);
  assert.equal(result.research.requestCount, 5, "failed attempts also consume the bounded request budget");
});

test("supplemental retrieval remains cancellable and cannot proceed to analysis after abort", async () => {
  const controller = new AbortController();
  let analyzed = false;
  const fixture = setup({ config: { timeoutMs: 5000, signal: controller.signal }, analyzer: async () => { analyzed = true; return answer; } });
  fixture.options.search = async (circleId, query, page) => {
    fixture.calls.push({ query, page });
    if (page === 3) controller.abort();
    return { items: [{ feedId: `${query}-${page}` }], pageInfo: { hasMore: true } };
  };
  await assert.rejects(runResearch(fixture.options), { name: "AbortError" });
  assert.equal(analyzed, false);
  assert.ok(fixture.calls.some(({ page }) => page === 3));
  assert.ok(fixture.calls.every(({ page }) => page <= 3));
  assert.ok(fixture.updates.every(({ status }) => status !== "analyzing"));
});

test("offline topic and answer-word directions supplement at least three AI directions within the same six-slot plan", async () => {
  const fixture = setup({
    planner: async () => ({ intent: "核对营业时间", queries: ["快递站", "驿站", "菜鸟驿站", "快递站营业时间", "驿站关门时间", "服务站"].map(direction) }),
    fuzzyPlanner: () => ({ queries: [
      { query: question, purpose: "原问题", kind: "original" },
      { query: "快递", purpose: "扩大快递主题召回", kind: "topic" },
      { query: "下班", purpose: "查找回答中常用的停止服务说法", kind: "intent" },
      { query: "取件", purpose: "服务近义表达", kind: "alias" },
    ] }),
  });
  const result = await runResearch(fixture.options);
  const directions = result.research.plan.queries;
  assert.deepEqual(directions.map(({ query }) => query), [question, "快递站", "驿站", "菜鸟驿站", "下班", "快递"]);
  assert.equal(directions.filter(({ source }) => source === "ai").length, 3);
  assert.equal(directions.filter(({ source }) => source === "fuzzy").length, 2);
  assert.equal(result.research.plan.strategy, "ai-fuzzy");
  assert.equal(fixture.calls.length, 6);
  assert.match(result.research.notes.join(" "), /2 个本地分词或近义表达/);
  assert.ok(result.items.every(item => item.matchedQueries.every(term => fixture.calls.some(call => call.query === term))));
});

test("presentation duplicates do not use slots and distinct courses or short intent terms are kept conservatively", async () => {
  const fixture = setup({
    query: "ＡＩ课程怎么选？",
    planner: async () => ({ intent: "课程选择", queries: ["AI课程", "AI课程进阶", "免费", "课程考核"].map(direction) }),
    fuzzyPlanner: () => ({ queries: [
      { query: "ＡＩ课程", purpose: "相同的宽词", kind: "topic" },
      { query: "免费", purpose: "相同的口语意图", kind: "intent" },
      { query: "人工智能", purpose: "不同的课程别称", kind: "alias" },
    ] }),
  });
  const result = await runResearch(fixture.options);
  const terms = result.research.plan.queries.map(({ query }) => query);
  assert.equal(terms.length, 6);
  assert.equal(terms.filter(term => term.normalize("NFKC") === "AI课程").length, 1);
  assert.ok(terms.includes("AI课程进阶"));
  assert.ok(terms.includes("人工智能"));
  assert.ok(terms.includes("免费"));
  assert.ok(terms.includes("课程考核"));
});

test("real offline expansion contributes contextual answer wording without exceeding the page budget", async () => {
  const fixture = setup({ fuzzyPlanner: planFuzzyQueries, planner: async () => ({ intent: "查找时间", queries: ["快递站", "菜鸟驿站", "驿站关门时间", "快递站营业时间"].map(direction) }) });
  fixture.options.search = async (circleId, query, page) => {
    fixture.calls.push({ query, page });
    return { items: Array.from({ length: 20 }, (_, index) => ({ feedId: `${query}-${page}-${index}`, content: "平台原始资料。" })), pageInfo: { hasMore: true } };
  };
  const result = await runResearch(fixture.options);
  const terms = result.research.plan.queries.map(({ query }) => query);
  assert.equal(terms[0], question);
  assert.ok(terms.includes("快递关门"));
  assert.ok(terms.includes("快递下班"));
  assert.ok(result.research.plan.queries.filter(({ source }) => source === "ai").length >= 3);
  assert.equal(fixture.calls.length, 12);
  assert.equal(result.research.fetchedCount, 240);
  assert.equal(result.items.length, 240);
  assert.ok(fixture.updates.every(({ progress }) => (progress.requestCount || 0) <= 12 && progress.loadedCount <= 240));
});

test("offline expansion does not silently replace an invalid or failed AI planning stage", async () => {
  let searched = false, analyzed = false;
  const fixture = setup({
    planner: async () => ({ intent: "无效计划", queries: [] }), fuzzyPlanner: planFuzzyQueries,
    search: async () => { searched = true; return { items: [] }; },
    analyzer: async () => { analyzed = true; return answer; },
  });
  await assert.rejects(runResearch(fixture.options), /没有生成可执行的检索计划/);
  fixture.options.planner = async () => { throw new Error("AI 规划服务失败"); };
  await assert.rejects(runResearch(fixture.options), /AI 规划服务失败/);
  assert.equal(searched, false);
  assert.equal(analyzed, false);
});

test("ranked source answers arrive before a held AI analysis and the successful answer replaces them", async () => {
  let finishAnalysis, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const fixture = setup({
    evidenceBuilder: buildResearchEvidence,
    search: async () => ({ items: [{ feedId: "direct", content: "快递站晚上八点关门。", time: "2026/12/20", url: "https://hy.sns.sohu.com/?feedDetail=direct" }], pageInfo: { hasMore: false } }),
    analyzer: async () => { entered(); return new Promise(resolve => { finishAnalysis = resolve; }); },
  });
  const pending = runResearch(fixture.options);
  await started;
  const snapshot = fixture.updates.find(update => update.status === "analyzing");
  assert.equal(snapshot.result.answer.fallback, true);
  assert.equal(snapshot.result.answer.answerOrigin, "ranked-sources");
  assert.equal(snapshot.result.answer.analysisStatus, "pending");
  assert.equal(snapshot.result.research.analysisStatus, "pending");
  assert.equal(snapshot.result.research.analysisSourceCount, 0);
  assert.match(snapshot.result.answer.lead.text, /晚上八点关门/);
  assert.equal(snapshot.result.evidence.sources.length, 1);
  finishAnalysis({ ...answer, summary: "AI综合答案", sourceCount: 1, sourceLimit: 12 });
  const result = await pending;
  assert.equal(result.answer.summary, "AI综合答案");
  assert.notEqual(result.answer.fallback, true);
  assert.equal(result.research.analysisStatus, "completed");
});

test("analysis timeouts retain cited ranked sources and keep the service error out of evidence gaps", async () => {
  const fixture = setup({
    evidenceBuilder: buildResearchEvidence,
    search: async () => ({ items: [{ feedId: "direct", content: "快递站晚上八点关门。", time: "2026/12/20", url: "https://hy.sns.sohu.com/?feedDetail=direct" }], pageInfo: { hasMore: false } }),
    analyzer: async () => { throw new Error("AI 请求超时，请重试分析"); },
  });
  await assert.rejects(runResearch(fixture.options), error => {
    const result = error.partialResult;
    assert.equal(result.answer.fallback, true);
    assert.equal(result.answer.analysisStatus, "failed");
    assert.equal(result.research.analysisStatus, "failed");
    assert.equal(result.research.analysisSourceCount, 0);
    assert.match(result.answer.lead.text, /晚上八点关门/);
    assert.match(result.answer.analysisError, /超时/);
    assert.ok(result.answer.gaps.every(gap => !/超时/.test(gap)));
    assert.equal(result.evidence.sources.length, 1);
    assert.equal(result.research.sourceLimit, 12);
    return true;
  });
});

test("planning has its own short cap while analysis respects the configured timeout and overall research budget", async () => {
  let planningTimeout, analysisTimeout;
  const fixture = setup({ config: { timeoutMs: 180000 },
    planner: async config => { planningTimeout = config.timeoutMs; return { queries: [direction("快递")] }; },
    analyzer: async config => { analysisTimeout = config.timeoutMs; return answer; },
  });
  await runResearch(fixture.options);
  assert.equal(planningTimeout, 30000);
  assert.equal(analysisTimeout, 180000);
  assert.equal(RESEARCH_LIMITS.durationMs, 300000);
});
