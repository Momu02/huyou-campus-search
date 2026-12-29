import test from "node:test";
import assert from "node:assert/strict";
import { annotateSourceConfidence } from "../lib/source-confidence.mjs";
import { buildEvidence, buildResearchEvidence, buildRankedSourceAnswer, buildLocalAnswer } from "../lib/answer-engine.mjs";

const NOW = Date.parse("2026-12-29T12:00:00+08:00");
const DAY = 86_400_000;
const SCHOOL = "示例大学";
const QUERY = "快递站几点关门";
const raw = (overrides = {}) => ({
  id: "S1", feedId: "one", origin: "community", text: "8点", context: "东海岸快递站几点关门？",
  url: "https://example.edu/one", timestamp: NOW - DAY, time: "2026/12/28", relevance: 1,
  answerRelevance: "direct", directAnswer: true, uncertainty: false, ...overrides,
});
const score = sources => annotateSourceConfidence(sources, { query: QUERY, school: SCHOOL, now: NOW });
const item = (overrides = {}) => ({
  feedId: "one", commentId: "reply-one", content: "8点", parentContent: "东海岸快递站几点关门？",
  url: "https://example.edu/one", author: "同学", timestamp: NOW - DAY, ...overrides,
});
const evidence = (items, extra = {}) => buildResearchEvidence({ query: QUERY, school: SCHOOL, items, relatedQueries: ["快递", "快递下班"], now: NOW, ...extra });

test("source scores expose transparent reasons and penalize old, undated and uncertain statements", () => {
  const fresh = score([raw()])[0].confidence;
  const old = score([raw({ timestamp: NOW - 300 * DAY })])[0].confidence;
  const undated = score([raw({ timestamp: null, time: "" })])[0].confidence;
  const uncertain = score([raw({ text: "听说是8点，可能不同。", uncertainty: true })])[0].confidence;
  assert.equal(fresh.level, "high");
  assert.ok(fresh.score > old.score && fresh.score > undated.score && fresh.score > uncertain.score);
  assert.notEqual(old.level, "high");
  assert.notEqual(undated.level, "high");
  assert.ok(old.reasons.some(reason => reason.includes("180天")));
  assert.ok(undated.reasons.some(reason => reason.includes("日期")));
  assert.ok(uncertain.reasons.some(reason => reason.includes("推测")));
  for (const value of [fresh, old, undated, uncertain]) {
    assert.ok(Number.isInteger(value.score) && value.score >= 0 && value.score <= 100);
    assert.ok(["high", "medium", "low"].includes(value.level));
  }
});

test("same-time agreement adds support only across distinct feeds in the same explicit scope", () => {
  const one = raw();
  const standalone = score([one])[0].confidence;
  const paired = score([one, raw({ id: "S2", feedId: "two", url: "https://example.edu/two", text: "八点" })]);
  assert.ok(paired[0].confidence.score > standalone.score);
  assert.ok(paired[0].confidence.reasons.some(reason => reason.includes("1个独立帖子")));
  const sameFeed = score([one, raw({ id: "S2", commentId: "another-comment" })]);
  assert.equal(sameFeed[0].confidence.score, standalone.score);
  assert.ok(!sameFeed[0].confidence.reasons.some(reason => reason.includes("独立帖子")));
});

test("matching clock values from different campuses never count as corroboration", () => {
  const east = raw();
  const west = raw({ id: "S2", feedId: "west", url: "https://example.edu/west", context: "金山快递站几点关门？" });
  const separate = [score([east])[0].confidence.score, score([west])[0].confidence.score];
  const paired = score([east, west]);
  assert.deepEqual(paired.map(source => source.confidence.score), separate);
  assert.ok(paired.every(source => !source.confidence.reasons.some(reason => reason.includes("独立帖子"))));
});

test("unknown site or a generic parent question does not establish a shared time scope", () => {
  for (const context of ["", "快递站几点关门？"]) {
    const first = raw({ text: "快递站8点下班。", context });
    const alone = score([first])[0].confidence.score;
    const together = score([first, raw({ id: "S2", feedId: "two", url: "https://example.edu/two", text: first.text, context })]);
    assert.equal(together[0].confidence.score, alone);
    assert.ok(together.every(source => source.confidence.score <= 74));
    assert.ok(together.every(source => source.confidence.reasons.some(reason => reason.includes("未注明具体校区或站点"))));
    assert.ok(together.every(source => !source.confidence.reasons.some(reason => reason.includes("独立帖子"))));
  }
});

test("a nickname and popularity cannot grant official or maintained-source status", () => {
  const regular = score([raw({ author: "普通同学" })])[0].confidence;
  const popular = score([raw({ author: "学校教务处官方", score: 9999999999, likes: 99999999, commentCount: 999999 })])[0].confidence;
  assert.deepEqual(popular, regular);
  const maintained = score([raw({ origin: "knowledge", claimStatus: "maintained" })])[0].confidence;
  assert.ok(maintained.reasons.some(reason => reason.includes("人工维护")));
  assert.ok(!maintained.reasons.some(reason => reason.includes("官方认证")));
});

test("each comment has its own score and fresh chatter cannot refresh an old direct reply", () => {
  const oldReply = { text: "8点", context: raw().context, timestamp: NOW - 300 * DAY, answerRelevance: "direct", directAnswer: true };
  const chatter = { text: "快递包裹最近很多。", context: raw().context, timestamp: NOW, answerRelevance: "supporting", directAnswer: false };
  const annotated = score([raw({ statements: [oldReply, chatter] })])[0];
  assert.equal(annotated.confidence.score, annotated.statements[0].confidence.score);
  assert.notEqual(annotated.confidence.level, "high");
  assert.ok(annotated.statements[1].confidence.reasons.some(reason => reason.includes("近90天")));
  assert.ok(annotated.statements[0].confidence.reasons.some(reason => reason.includes("180天")));
});

test("research sorts direct answers ahead of fresher background before comparing scores", () => {
  const data = evidence([
    item({ content: "听说快递站8点关门。", timestamp: NOW - 300 * DAY }),
    item({ feedId: "noise", commentId: "", content: "快递包裹最近很多。", parentContent: "", timestamp: NOW, url: "https://example.edu/noise" }),
  ]);
  assert.equal(data.sources[0].feedId, "one");
  assert.equal(data.sources[0].directAnswer, true);
  assert.ok(data.sources[0].confidence.score < data.sources[1].confidence.score, "Even a higher-scored background item cannot replace a direct answer");
  assert.ok(data.sources.every(source => source.confidence && source.statements.every(statement => statement.confidence)));
});

test("highest-scored original short reply yields an immediate cited answer without AI", () => {
  const data = evidence([
    item({ content: "8点", timestamp: NOW - 300 * DAY }),
    item({ feedId: "recent", commentId: "recent-reply", content: "八点半", timestamp: NOW - DAY, url: "https://example.edu/recent" }),
  ]);
  const answer = buildRankedSourceAnswer(data, { now: NOW });
  assert.equal(answer.answerOrigin, "ranked-sources");
  assert.equal(answer.fallback, true);
  assert.equal(answer.lead.text, "八点半");
  assert.deepEqual(answer.lead.quotes, [{ sourceId: data.sources[0].id, text: "八点半" }]);
  assert.deepEqual(answer.lead.sourceScope, ["东海岸"]);
  assert.equal(answer.lead.confidence.score, data.sources[0].confidence.score);
  assert.ok(answer.lead.sourceTime);
  assert.equal(answer.points.length, 1);
  assert.equal(answer.sourceCount, 1);
  assert.equal(answer.rankedSourceCount, 2);
  assert.ok(!answer.gaps.length);
});

test("fallback retains cited different times for the same site but does not call different sites a conflict", () => {
  const sameSite = evidence([
    item({ content: "8点" }),
    item({ feedId: "two", commentId: "reply-two", content: "9点", url: "https://example.edu/two" }),
  ]);
  const answer = buildRankedSourceAnswer(sameSite, { now: NOW });
  assert.equal(answer.conflicts.length, 1);
  assert.equal(answer.conflicts[0].sourceIds.length, 2);
  assert.deepEqual(new Set(answer.conflicts[0].quotes.map(({ text }) => text)), new Set(["8点", "9点"]));
  assert.ok(!/哪(?:一)?方.*错误|已核验/u.test(answer.conflicts[0].text));
  const differentSites = evidence([
    item({ content: "8点" }),
    item({ feedId: "west", commentId: "west-reply", content: "9点", parentContent: "金山快递站几点关门？", url: "https://example.edu/west" }),
  ]);
  assert.equal(buildRankedSourceAnswer(differentSites, { now: NOW }).conflicts.length, 0);
});

test("fallback never promotes a question or background into a factual answer", () => {
  const questions = evidence([item({ content: "快递站几点关门？" })]);
  const background = evidence([item({ content: "快递包裹最近很多。" })]);
  for (const data of [questions, background]) {
    const answer = buildRankedSourceAnswer(data, { now: NOW });
    assert.equal(answer.lead, null);
    assert.deepEqual(answer.points, []);
    assert.ok(answer.gaps.length);
  }
  const malformed = { query: QUERY, school: SCHOOL, sources: [raw({ text: "快递站几点关门？", directAnswer: true })] };
  assert.equal(buildRankedSourceAnswer(malformed, { now: NOW }).lead, null);
});

test("a stale selected quote keeps its date and uncertainty while legacy local mode remains unchanged", () => {
  const data = evidence([item({ content: "听说快递站8点关门。", timestamp: NOW - 300 * DAY })]);
  const answer = buildRankedSourceAnswer(data, { now: NOW });
  assert.equal(answer.lead.text, "听说快递站8点关门。");
  assert.ok(answer.caveats.some(reason => reason.includes("日期")));
  assert.ok(answer.caveats.some(reason => reason.includes("推测")));
  const legacy = buildEvidence({ query: QUERY, school: SCHOOL, items: [item({ content: "快递站晚上8点关门。" })], now: NOW });
  assert.ok(legacy.sources[0].confidence);
  assert.equal(buildLocalAnswer(legacy).mode, "local");
  assert.match(buildLocalAnswer(legacy).points[0].text, /社区原文摘录/);
});

test("course-specific original statements can form a cited local extract without fabricated teacher rankings", () => {
  const data = evidence([item({ content: "中国近现代史纲要张老师讲解清晰，每周有两次作业。", parentContent: "近代史选哪个老师？" })], {
    query: "近代史选哪个老师", relatedQueries: ["中国近现代史纲要", "史纲"],
  });
  const answer = buildRankedSourceAnswer(data, { now: NOW });
  assert.equal(answer.lead.text, data.sources[0].text);
  assert.deepEqual(answer.comparisons, []);
  assert.ok(!/第一名|官方推荐/u.test(answer.summary));
});
