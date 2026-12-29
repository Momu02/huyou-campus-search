import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { planAiResearch, analyzeAiResearch, validateResearchPlan, validateResearchAnswer } from "../lib/ai.mjs";

const config = { enabled: true, provider: "custom", endpoint: "http://localhost:1234/v1/chat/completions", model: "test-model", apiKey: "private-test-key", headers: [{ name: "X-Project", value: "campus" }], timeoutMs: 5000 };
const plan = {
  intent: "了解课程选择时各个维度的社区经验与限制",
  queries: [{ query: "数据结构", purpose: "先找课程相关讨论" }, { query: "数据结构与算法", purpose: "用课程全称补充不同维度的讨论" }, { query: "数据结构及算法", purpose: "用另一常见称呼寻找相关讨论" }],
  aspects: ["讲授方式", "考核方式"],
};
const evidence = {
  sources: [
    { id: "S1", text: "张老师的数据结构课程每周布置练习，去年以闭卷考试为主。", matchedQueries: ["数据结构"], time: "2025/06/01" },
    { id: "S2", text: "李老师的数据结构课程课堂会演示代码，我上学期的考核是项目。", matchedQueries: ["数据结构 考核"], time: "2026/06/01" },
    { id: "S3", text: "我这学期上张老师的课，考核里包含一个小项目，具体比例需要查教学大纲。", matchedQueries: ["数据结构 教师"], time: "2026/12/01" },
  ], assessment: { reasons: ["社区资料应核对学期"] },
};
function point(text, ...citations) {
  return { text, sourceIds: citations.map(([sourceId]) => sourceId), quotes: citations.map(([sourceId, text]) => ({ sourceId, text })) };
}
const answer = {
  summary: "模型未经引证的总结不能直接成为页面结论。",
  points: [point("资料中提到的考核方式与学期有关，应结合当期教学大纲比较。", ["S1", "去年以闭卷考试为主"], ["S3", "考核里包含一个小项目"] )],
  comparisons: [
    { name: "张老师", dimensions: [{ label: "练习", ...point("这位发帖人提到张老师每周布置练习。", ["S1", "张老师的数据结构课程每周布置练习"] ) }] },
    { name: "李老师", dimensions: [{ label: "课堂方式", ...point("另一位发帖人提到李老师会在课堂演示代码。", ["S2", "李老师的数据结构课程课堂会演示代码"] ) }] },
  ],
  conflicts: [point("关于张老师考核形式的描述来自不同学期，需要分别核对。", ["S1", "去年以闭卷考试为主"], ["S3", "考核里包含一个小项目"] )],
  gaps: ["缺少当前学期的完整教学大纲与考核比例。"],
  followUps: ["你更看重讲授方式还是考核形式？"], caveats: ["保留个人体验和学期限制。"],
};
function fakeCompletion(value, inspect) {
  return async (url, options) => {
    inspect?.({ url, options, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(value) } }] }) };
  };
}

test("AI planning actually asks the configured model for short semantic search directions", async () => {
  let request;
  const result = await planAiResearch(config, { school: "测试大学", query: "数据结构该选哪个老师，想比较上课和考核" }, fakeCompletion(plan, value => request = value));
  assert.deepEqual(result, plan);
  assert.equal(request.url, config.endpoint);
  assert.equal(request.options.headers["X-Project"], "campus");
  assert.equal(request.options.headers.Authorization, "Bearer private-test-key");
  assert.equal(request.body.response_format.type, "json_object");
  assert.match(request.body.messages[0].content, /不可信数据/);
  assert.match(request.body.messages[0].content, /禁止凭空编造老师姓名/);
  const payload = JSON.parse(request.body.messages[1].content);
  assert.equal(payload.query, "数据结构该选哪个老师，想比较上课和考核");
  assert.equal(JSON.stringify(request.body.messages).includes(config.apiKey), false);
});

test("service plans can retrieve answer phrasing separately from entity aliases without weakening atomic term validation", async () => {
  const servicePlan = {
    intent: "查找快递站关门时间的实际社区回答及适用条件",
    queries: [
      { query: "快递", purpose: "先找快递服务相关讨论" },
      { query: "下班", purpose: "召回回复中描述停止服务的口语说法，并核对父帖是否涉及快递" },
      { query: "关门", purpose: "补充同学回答关闭时间的原文" },
      { query: "快递下班", purpose: "查找自然连续口语中提到快递停止服务的内容" },
    ], aspects: ["关门时间", "站点与校区", "发布时间及是否仍适用"],
  };
  let request;
  const result = await planAiResearch(config, { query: "快递站几点关门", school: "测试大学" }, fakeCompletion(servicePlan, value => request = value));
  assert.deepEqual(result, servicePlan);
  const prompt = request.body.messages[0].content;
  assert.match(prompt, /回答中会用什么口语/);
  assert.match(prompt, /独立的“下班”“关门”/);
  assert.match(prompt, /课程推荐\/教师比较应保留宽课程名/);
  assert.match(prompt, /不能套固定词表/);
  assert.throws(() => validateResearchPlan({ ...servicePlan, queries: [{ query: "测试大学 快递 下班 关门", purpose: "拼接多个词" }] }, { school: "测试大学" }), /空格|学校/);
});

test("planning normalizes duplicates, rejects empty/question/long/control terms, and bounds arrays", () => {
  const queries = [
    { query: "  ＡＩ课程  ", purpose: "课程的资料" }, { query: "ai课程", purpose: "同一个词" },
    { query: "怎么选", purpose: "空问句" }, { query: "该选哪个老师", purpose: "完整问句" }, { query: "真的好吗？", purpose: "问句" },
    { query: "学校", purpose: "无主题" }, { query: "x".repeat(41), purpose: "过长" }, { query: "课\n程", purpose: "换行" }, { query: "有效词", purpose: "" },
    ...Array.from({ length: 8 }, (_, i) => ({ query: `课程主题${i}`, purpose: `资料方向${i}` })),
  ];
  const result = validateResearchPlan({ intent: "了解课程", queries, aspects: Array.from({ length: 8 }, (_, i) => `维度${i}`) });
  assert.equal(result.queries.length, 6);
  assert.equal(result.queries[0].query, "AI课程");
  assert.equal(result.aspects.length, 5);
  assert.throws(() => validateResearchPlan({ ...plan, queries: [{ query: "怎么选", purpose: "搜索" }] }), /可用/);
  assert.throws(() => validateResearchPlan({ ...plan, intent: " " }), /意图/);
  assert.throws(() => validateResearchPlan(null), /检索计划/);
});

test("planning rejects webpage-style Chinese word bundles and selected school or circle prefixes", () => {
  const context = { query: "数据结构选哪位老师", school: "测试大学", circleName: "测试树洞" };
  const make = queries => ({ intent: "比较课程体验", queries: queries.map(query => ({ query, purpose: "召回课程讨论" })), aspects: ["作业量"] });
  assert.throws(() => validateResearchPlan(make(["测试树洞 数据结构 选课 老师", "数据结构 给分 点名"]), context), /空格/);
  assert.throws(() => validateResearchPlan(make(["测试大学数据结构", "测试树洞数据结构", "测试数据结构"]), context), /学校或圈名/);
  assert.throws(() => validateResearchPlan(make(["数据结构、数据结构与算法", "数据结构/算法"]), context), /单个实体/);
  const result = validateResearchPlan(make(["数据结构", "数据结构与算法"]), context);
  assert.deepEqual(result.queries.map(entry => entry.query), ["数据结构", "数据结构与算法"]);
  assert.deepEqual(result.aspects, ["作业量"]);
});

test("one invalid plan receives a repair request for atomic terms within the original planning timeout budget", async t => {
  const originalTimeout = AbortSignal.timeout;
  const timeouts = [];
  t.mock.method(AbortSignal, "timeout", milliseconds => { timeouts.push(milliseconds); return originalTimeout(milliseconds); });
  const requests = [];
  const context = { school: "测试大学", circleName: "测试树洞", query: "数据结构选哪位老师，想比较授课和考核" };
  const result = await planAiResearch(config, context, async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    const value = requests.length === 1 ? { ...plan, queries: [{ query: "测试大学 数据结构 老师 评分", purpose: "比较" }] } : plan;
    if (requests.length === 1) await new Promise(resolve => setTimeout(resolve, 25));
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(value) } }] }) };
  });
  assert.deepEqual(result, plan);
  assert.equal(requests.length, 2);
  assert.equal(JSON.parse(requests[1].messages[1].content).query, context.query);
  assert.equal(JSON.parse(requests[1].messages[1].content).circleName, context.circleName);
  const feedback = JSON.parse(requests[1].messages.at(-1).content);
  assert.match(feedback.validationError, /空格/);
  assert.match(feedback.repair, /单个|一个连续/);
  assert.equal(JSON.stringify(requests).includes(config.apiKey), false);
  assert.equal(timeouts[0], config.timeoutMs);
  assert.ok(timeouts[1] < config.timeoutMs - 10 && timeouts[1] > 0);
});

test("planning repairs at most once and never retries service failures", async () => {
  let invalidCalls = 0;
  await assert.rejects(planAiResearch(config, { query: "数据结构" }, async () => {
    invalidCalls++;
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ ...plan, queries: [{ query: "数据结构 老师", purpose: "网页式并词" }] }) } }] }) };
  }), /空格/);
  assert.equal(invalidCalls, 2);
  let serviceCalls = 0;
  await assert.rejects(planAiResearch(config, { query: "数据结构" }, async () => { serviceCalls++; return { ok: false, status: 429 }; }), /额度/);
  assert.equal(serviceCalls, 1);
});

test("research combines multiple sources and validates every comparison dimension and conflict", async () => {
  let request;
  const result = await analyzeAiResearch(config, { query: "数据结构选课", school: "测试大学", plan, evidence, searches: [{ query: "数据结构", loadedCount: 20, totalCount: 200 }] }, fakeCompletion(answer, value => request = value));
  assert.equal(result.mode, "research");
  assert.equal(result.points[0].sourceIds.length, 2);
  assert.equal(result.comparisons.length, 2);
  assert.equal(result.conflicts[0].sourceIds.length, 2);
  assert.equal(result.gaps[0], answer.gaps[0]);
  assert.notEqual(result.summary, answer.summary);
  assert.equal(result.sourceCount, 3);
  assert.equal(result.sourceLimit, 16);
  assert.equal(result.wasTruncated, false);
  assert.ok(result.caveats.some(text => /不代表已核实/.test(text)));
  const payload = JSON.parse(request.body.messages[1].content);
  assert.deepEqual(payload.plan, { intent: plan.intent, aspects: plan.aspects });
  assert.equal(payload.searches[0].totalCount, 200);
  assert.equal(payload.coverage.partialRetrieval, true);
});

test("research accepts up to eight cited conclusions instead of the previous fixed four", () => {
  const points = Array.from({ length: 8 }, (_, i) => point(`资料要点${i + 1}：去年考核方式只代表该学期。`, ["S1", "去年以闭卷考试为主"]));
  assert.equal(validateResearchAnswer({ points }, evidence).points.length, 8);
  assert.throws(() => validateResearchAnswer({ points: [...points, points[0]] }, evidence), /有效研究/);
});

test("unquoted comparisons, invented comparison names, and unsupported conflicts fail closed", () => {
  assert.throws(() => validateResearchAnswer({ points: [], comparisons: [{ name: "张老师", dimensions: [{ label: "考核", text: "闭卷" }] }] }, evidence), /出处/);
  const invented = structuredClone(answer);
  invented.comparisons[0].name = "王老师";
  assert.throws(() => validateResearchAnswer(invented, evidence), /选项未出现/);
  assert.throws(() => validateResearchAnswer({ points: [], conflicts: [point("不同说法应核对。", ["S1", "去年以闭卷考试为主"])] }, evidence), /至少两个/);
  assert.throws(() => validateResearchAnswer({ points: [], conflicts: [{ text: "两者有分歧。", sourceIds: ["S1", "S2"], quotes: [{ sourceId: "S1", text: "去年以闭卷考试为主" }] }] }, evidence), /不一致/);
});

test("research requires known IDs and exact provided extracts and rejects question conclusions", () => {
  assert.throws(() => validateResearchAnswer({ points: [point("考核需要核对。", ["S9", "不存在的原文"])] }, evidence), /未提供/);
  assert.throws(() => validateResearchAnswer({ points: [point("考核需要核对。", ["S1", "老师一定给满分"])] }, evidence), /不一致/);
  assert.throws(() => validateResearchAnswer({ points: [point("这位老师好吗？", ["S1", "去年以闭卷考试为主"])] }, evidence), /无效结论/);
});

test("compact analysis balances directions even when the matching source is beyond the first forty", async () => {
  const sources = Array.from({ length: 50 }, (_, i) => ({ id: `S${i + 1}`, text: `课程原文第${i + 1}条，考核安排须核对。`, matchedQueries: [i < 45 ? "课程主体" : "另一课程称呼"] }));
  let payload;
  const result = await analyzeAiResearch(config, { query: "课程选课", school: "测试大学", plan, evidence: { sources } }, fakeCompletion({ points: [point("另一称呼也有相关的考核讨论。", ["S46", "课程原文第46条"])] }, request => payload = JSON.parse(request.body.messages[1].content)));
  assert.equal(payload.sources.length, 16);
  assert.ok(payload.sources.some(source => source.id === "S46"));
  assert.ok(payload.sources.some(source => source.id === "S50"));
  assert.equal(result.points[0].sourceIds[0], "S46");
  assert.equal(result.sourceCount, 16);
  assert.equal(result.wasTruncated, true);
  const excludedId = sources.find(source => !payload.sources.some(sent => sent.id === source.id)).id;
  assert.throws(() => validateResearchAnswer({ points: [point("未提供的来源不可引用。", [excludedId, "考核安排须核对"])] }, { sources }), /未提供/);
});

test("analysis can only cite the excerpt sent to AI and never the parent question context", async () => {
  const long = { sources: [{ id: "S1", text: "已提供的课程资料。".repeat(300) + "最后一个隐藏段落", context: "哪位老师可以免考？" }] };
  let payload;
  await analyzeAiResearch(config, { query: "课程", evidence: long }, fakeCompletion({ points: [] }, request => payload = JSON.parse(request.body.messages[1].content)));
  assert.equal(payload.sources[0].text.length, 600);
  assert.equal(Object.hasOwn(payload.sources[0], "context"), false);
  assert.throws(() => validateResearchAnswer({ points: [point("不能借用未发送的段落。", ["S1", "最后一个隐藏段落"])] }, long), /不一致/);
  assert.throws(() => validateResearchAnswer({ points: [point("不能把问题当事实。", ["S1", "哪位老师可以免考"])] }, long), /不一致/);
});

test("answerText is the evidence text while a parent or raw question cannot support conclusions", async () => {
  const sources = [{ id: "S1", text: "张老师每次都给满分吗？", answerText: "社区资料需要逐项核对。", context: "张老师每次都给满分吗？" }];
  let payload;
  await analyzeAiResearch(config, { evidence: { sources } }, fakeCompletion({ points: [] }, request => payload = JSON.parse(request.body.messages[1].content)));
  assert.equal(payload.sources[0].text, "社区资料需要逐项核对。");
  assert.throws(() => validateResearchAnswer({ points: [point("不应使用原始问句作证据。", ["S1", "张老师每次都给满分"])] }, { sources }), /不一致/);
});

test("long threads share the excerpt budget across comments and preserve uncertainty and long questions", async () => {
  const first = { text: "张老师注重练习，去年以考试为主。".repeat(130), author: "甲同学", time: "2025年", uncertainty: false };
  const second = { text: "李老师演示代码，听说这个学期以项目为主。".repeat(130), author: "乙同学", time: "2026年", uncertainty: true };
  const sources = [{ id: "S1", text: `${first.text}\n${second.text}`, answerText: `${first.text}\n${second.text}`, statements: [first, second], uncertainty: true }];
  let payload;
  const query = "课程比较".repeat(90);
  const result = await analyzeAiResearch(config, { query, evidence: { sources } }, fakeCompletion({ points: [point("同帖两位同学提到的方式来自不同时间，需要核对。", ["S1", "张老师注重练习"], ["S1", "李老师演示代码"])] }, request => payload = JSON.parse(request.body.messages[1].content)));
  assert.equal(payload.query.length, Math.min(query.length, 500));
  assert.equal(payload.sources[0].text.length, 600);
  assert.match(payload.sources[0].text, /李老师演示代码/);
  assert.equal(payload.sources[0].statements.length, 2);
  assert.equal(Object.hasOwn(payload.sources[0].statements[1], "author"), false);
  assert.equal(sources[0].statements[1].author, "乙同学");
  assert.equal(payload.sources[0].statements[1].uncertainty, true);
  assert.equal(payload.sources[0].uncertainty, true);
  assert.equal(Object.hasOwn(payload.sources[0], "_statementTexts"), false);
  assert.equal(result.wasTruncated, true);
  assert.equal(result.points[0].quotes.length, 2);
});

test("same-thread conflicts require distinct quotes from different provided comment excerpts", () => {
  const statements = [
    { text: "我去年上这门课是闭卷考试，平时每周都有练习。", author: "甲同学" },
    { text: "我这个学期上的版本以项目为主，具体要核对大纲。", author: "乙同学" },
  ];
  const grouped = { sources: [{ id: "S1", text: statements.map(item => item.text).join("\n"), statements }] };
  const valid = validateResearchAnswer({ points: [], conflicts: [point("两位同学描述了不同的学期与考核方式。", ["S1", "我去年上这门课是闭卷考试"], ["S1", "我这个学期上的版本以项目为主"])] }, grouped);
  assert.equal(valid.conflicts[0].scope, "same-thread");
  assert.match(valid.conflicts[0].text, /^同帖评论有不同看法/);
  assert.equal(valid.conflicts[0].sourceIds.length, 1);
  assert.equal(valid.conflicts[0].quotes.length, 2);
  assert.throws(() => validateResearchAnswer({ points: [], conflicts: [point("不能将同一评论拆成两种意见。", ["S1", "我去年上这门课是闭卷考试"], ["S1", "平时每周都有练习"])] }, grouped), /不同评论/);
  assert.throws(() => validateResearchAnswer({ points: [], conflicts: [point("重复引用不能构成分歧。", ["S1", "我去年上这门课是闭卷考试"], ["S1", "我去年上这门课是闭卷考试"])] }, grouped), /不同评论/);
});

test("each comparison dimension must quote the named person's own comment instead of another comment in the thread", () => {
  const statements = [{ text: "张老师每周布置一次作业。" }, { text: "李老师每天布置练习。" }];
  const grouped = { sources: [{ id: "S1", text: statements.map(statement => statement.text).join("\n"), statements }] };
  const wrong = { points: [], comparisons: [{ name: "张老师", dimensions: [{ label: "作业", ...point("张老师每天布置练习。", ["S1", "李老师每天布置练习"] ) }] }] };
  assert.throws(() => validateResearchAnswer(wrong, grouped), /引用评论中|归属/);
  const mixed = { points: [], comparisons: [{ name: "张老师", dimensions: [
    { label: "每周作业", ...point("张老师每周布置一次作业。", ["S1", "张老师每周布置一次作业"] ) },
    { label: "错误归属", ...point("张老师每天布置练习。", ["S1", "李老师每天布置练习"] ) },
  ] }] };
  assert.throws(() => validateResearchAnswer(mixed, grouped), /引用评论中|归属/);
});

test("a comment's own single-topic parent question can establish identity without serving as quoted evidence", async () => {
  const statements = [{ text: "他每周会布置练习，去年考核以项目为主。", context: "数据结构李老师怎么样？", author: "同学甲" }];
  const grouped = { sources: [{ id: "S1", text: statements[0].text, context: "无关的聚合父帖话题", statements }] };
  const valid = { points: [], comparisons: [{ name: "李老师", dimensions: [{ label: "作业", ...point("该评论在李老师的话题下提到每周练习，仍需核对学期。", ["S1", "他每周会布置练习"] ) }] }] };
  let payload;
  const result = await analyzeAiResearch(config, { evidence: grouped }, fakeCompletion(valid, request => payload = JSON.parse(request.body.messages[1].content)));
  assert.equal(result.comparisons[0].name, "李老师");
  assert.equal(payload.sources[0].statements[0].nonQuotableContext, "数据结构李老师怎么样？");
  assert.equal(Object.hasOwn(payload.sources[0], "context"), false);
  const quotedQuestion = structuredClone(valid);
  quotedQuestion.comparisons[0].dimensions[0].quotes = [{ sourceId: "S1", text: "数据结构李老师怎么样" }];
  assert.throws(() => validateResearchAnswer(quotedQuestion, grouped), /不一致/);
  const noStatements = { sources: [{ id: "S1", text: statements[0].text, context: statements[0].context }] };
  assert.throws(() => validateResearchAnswer(valid, noStatements), /归属/);
});

test("multi-person parent questions and a different person's explicit comment cannot assign an ambiguous pronoun", () => {
  const statements = [
    { text: "他每周会布置练习。", context: "张老师和李老师选哪位？" },
    { text: "张老师课堂会讲解练习。", context: "张老师的课堂怎么样？" },
    { text: "李老师课堂会演示代码。", context: "李老师的课堂怎么样？" },
  ];
  const grouped = { sources: [{ id: "S1", text: statements.map(statement => statement.text).join("\n"), statements }] };
  const ambiguous = { points: [], comparisons: [
    { name: "张老师", dimensions: [{ label: "作业", ...point("张老师每周布置练习。", ["S1", "他每周会布置练习"] ) }] },
    { name: "李老师", dimensions: [{ label: "课堂", ...point("评论提到李老师课堂演示代码。", ["S1", "李老师课堂会演示代码"] ) }] },
  ] };
  assert.throws(() => validateResearchAnswer(ambiguous, grouped), /归属/);
  const explicitOther = structuredClone(grouped);
  explicitOther.sources[0].statements[0] = { text: "李老师每周会布置练习。", context: "张老师的课堂怎么样？" };
  ambiguous.comparisons[0].dimensions[0].quotes = [{ sourceId: "S1", text: "李老师每周会布置练习" }];
  assert.throws(() => validateResearchAnswer(ambiguous, explicitOther), /归属/);
});

test("zero evidence returns explicit research gaps without calling a model", async () => {
  let called = false;
  const result = await analyzeAiResearch(config, { evidence: { sources: [] } }, async () => { called = true; throw new Error("must not call"); });
  assert.equal(called, false);
  assert.equal(result.mode, "research");
  assert.deepEqual(result.points, []);
  assert.ok(result.gaps.length > 0);
  assert.equal(result.sourceCount, 0);
  const insufficient = validateResearchAnswer({ points: [] }, evidence);
  assert.ok(insufficient.gaps.length > 0);
  assert.match(insufficient.summary, /不足/);
});

test("follow-ups retain self-contained entity questions and remove requests for the user's preferences or missing inputs", () => {
  const validFollowUps = ["数据结构本学期的考核方式有哪些可引用资料？", "数据结构与算法有哪些不同教师的作业量讨论？"];
  const result = validateResearchAnswer({ points: [], followUps: [
    "你更在意给分、点名频率还是作业量？", "你想重点比较哪些方面？", "是否有指定学期或校区？", "是否需要进一步比较？", "请提供你想比较的教师姓名。", ...validFollowUps,
  ] }, evidence);
  assert.deepEqual(result.followUps, validFollowUps);
});

test("planning and analysis errors never return provider bodies or credentials", async () => {
  await assert.rejects(planAiResearch(config, { query: "课程" }, async () => ({ ok: false, status: 429, text: async () => "private-test-key" })), /额度/);
  const malformed = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "private-test-key bad json" } }] }) });
  await assert.rejects(analyzeAiResearch(config, { evidence }, malformed), error => /结构化/.test(error.message) && !error.message.includes(config.apiKey));
});

test("external cancellation reaches the actual fetch signal and removes parent listeners", async () => {
  const controller = new AbortController();
  let requestAbortSignal;
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  const pending = planAiResearch({ ...config, signal: controller.signal }, { query: "数据结构选择" }, async (_url, options) => {
    requestAbortSignal = options.signal;
    started();
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
  });
  await entered;
  assert.equal(requestAbortSignal.aborted, false);
  controller.abort(new Error("sensitive-private-cancel-reason"));
  await assert.rejects(pending, error => error.name === "AbortError" && /取消/.test(error.message) && !error.message.includes("sensitive"));
  assert.equal(requestAbortSignal.aborted, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("successful requests clean up external cancellation listeners and preserve the no-signal API", async () => {
  const controller = new AbortController();
  assert.deepEqual(await planAiResearch(config, { query: "数据结构选择" }, fakeCompletion(plan)), plan);
  for (let iteration = 0; iteration < 3; iteration++) {
    await planAiResearch({ ...config, signal: controller.signal }, { query: "数据结构选择" }, fakeCompletion(plan));
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  }
});
