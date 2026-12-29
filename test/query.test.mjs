import test from "node:test";
import assert from "node:assert/strict";
import { planQuery, planFuzzyQueries, fuzzyMatchScore } from "../lib/query.mjs";

const terms = (query, options) => planFuzzyQueries(query, options).queries.map(item => item.query);

test("legacy fallback planning preserves its exact public contract", () => {
  assert.deepEqual(planQuery("图书馆几点关门"), { original: "图书馆几点关门", fallback: "图书馆" });
  assert.deepEqual(planQuery("图书馆"), { original: "图书馆", fallback: "" });
  assert.deepEqual(planQuery("奖学金"), { original: "奖学金", fallback: "" });
  assert.deepEqual(planQuery("饭卡丢了怎么办"), { original: "饭卡丢了怎么办", fallback: "校园卡" });
});

test("service questions retain the original, a broad topic and distinct scoped event phrases", () => {
  const plan = planFuzzyQueries("快递站几点关门");
  assert.deepEqual(plan.queries.map(({ query }) => query), ["快递站几点关门", "快递", "快递关门", "快递下班"]);
  assert.deepEqual(plan.queries.map(({ kind }) => kind), ["original", "topic", "intent", "intent"]);
  assert.deepEqual(plan.coreTerms, ["快递"]);
  assert.deepEqual(plan.intents, ["closing"]);
  assert.ok(plan.queries.every(item => item.purpose.length > 0 && !/\s/u.test(item.query)));
  assert.ok(!plan.queries.some(({ query }) => query === "下班"), "The extra direction must not be flooded by unrelated work shifts");
});

test("intent phrases are generic vocabulary composition rather than a special parcel query", () => {
  assert.ok(terms("图书馆几点关门").includes("图书馆下班"));
  assert.ok(terms("打印多少钱").includes("打印收费"));
  assert.ok(terms("打印多少钱").includes("打印价格"));
  assert.ok(terms("校车在哪").includes("校车位置"));
  assert.ok(terms("快递站几点开门").includes("快递上班"));
});

test("known history-course aliases expand vocabulary without inventing people or ratings", () => {
  assert.deepEqual(terms("近代史选哪个老师"), ["近代史选哪个老师", "近代史", "中国近现代史纲要", "史纲"]);
  assert.ok(terms("史纲").includes("中国近现代史纲要"));
  assert.deepEqual(terms("心理学选哪个老师"), ["心理学选哪个老师", "心理学"]);
  assert.deepEqual(terms("心理学老师怎么样"), ["心理学老师怎么样", "心理学"]);
  assert.deepEqual(planFuzzyQueries("心理学老师怎么样").coreTerms, ["心理学"]);
  assert.ok(!terms("近代史选哪个老师").some(value => /老师|评价|给分/u.test(value) && value !== "近代史选哪个老师"));
});

test("a plain unknown word remains one direction and unfamiliar phrases use real segmented words", () => {
  assert.deepEqual(terms("实习"), ["实习"]);
  assert.deepEqual(terms("奖学金"), ["奖学金"]);
  const plan = planFuzzyQueries("实验室门禁怎么办理");
  assert.ok(plan.queries.some(({ query }) => query === "实验室"));
  assert.ok(plan.queries.some(({ query }) => query === "门禁"));
  assert.ok(plan.queries.every(({ query }) => query === plan.original || plan.original.includes(query)));
});

test("directions are bounded, deduplicated and do not use Chinese whitespace AND bundles", () => {
  const spaced = planFuzzyQueries(" 图书馆 开放 时间 ");
  assert.equal(spaced.original, "图书馆 开放 时间");
  assert.ok(spaced.queries.every(({ query }) => !/\s/u.test(query) && query.length <= 40));
  assert.equal(terms("快递站几点关门", { limit: 2 }).length, 2);
  assert.equal(terms("快递站几点关门", { limit: 99 }).length, 4);
  assert.equal(terms("快递站几点关门", { limit: 0 }).length, 1);
  assert.equal(terms("快递站几点关门", { limit: Infinity }).length, 4);
  assert.deepEqual(terms(null), []);
  const long = planFuzzyQueries(`请问${"我想了解".repeat(20)}快递站几点关门`);
  assert.ok(long.queries.length > 0 && long.queries.every(({ query }) => query.length <= 40));
  assert.equal(new Set(spaced.queries.map(({ query }) => query.toLowerCase())).size, spaced.queries.length);
});

test("closing-time paraphrases score highly while unscoped work-shift hits fail the topic gate", () => {
  const query = "快递站几点关门";
  const direct = fuzzyMatchScore(query, { text: "快递站8点就下班了。" });
  assert.ok(direct >= 0.9);
  assert.ok(fuzzyMatchScore(query, { text: "驿站晚上八点打烊。" }) >= 0.9);
  assert.equal(fuzzyMatchScore(query, { text: "今晚兼职晚上8点下班。" }), 0);
  assert.equal(fuzzyMatchScore(query, { text: "图书馆晚上8点关门。" }), 0);
  assert.ok(direct > fuzzyMatchScore(query, { text: "快递今天到货了，包装完整。" }));
  assert.ok(direct > fuzzyMatchScore(query, { text: "快递站早上八点开门。" }));
});

test("a short reply inherits its topic from its own parent question without making the question an answer", () => {
  const query = "快递站几点关门";
  assert.ok(fuzzyMatchScore(query, { text: "20:30", context: "快递站几点关门？" }) >= 0.8);
  assert.ok(fuzzyMatchScore(query, { text: "八点半", context: "菜鸟驿站几点下班？" }) >= 0.8);
  assert.equal(fuzzyMatchScore(query, { text: "20:30", context: "图书馆几点关门？" }), 0);
  assert.equal(fuzzyMatchScore(query, { text: "20:30" }), 0);
  assert.ok(fuzzyMatchScore(query, { text: "20:30", context: "快递站几点关门？" }) > fuzzyMatchScore(query, { text: "最近包裹很多。", context: "快递站几点关门？" }));
});

test("location and price synonyms retain the requested entity", () => {
  assert.ok(fuzzyMatchScore("快递站在哪", { text: "驿站位于东门二楼。" }) >= 0.9);
  assert.ok(fuzzyMatchScore("打印多少钱", { text: "复印每页收费0.2元。" }) >= 0.9);
  assert.ok(fuzzyMatchScore("打印多少钱", { text: "打印免费。" }) >= 0.9);
  assert.equal(fuzzyMatchScore("打印多少钱", { text: "食堂每份收费12元。" }), 0);
  assert.equal(fuzzyMatchScore("快递站在哪", { text: "图书馆在北门。" }), 0);
});

test("course alias scoring recognizes the subject and rejects other teacher discussions", () => {
  assert.ok(fuzzyMatchScore("近代史选哪个老师", { text: "中国近现代史纲要张老师每周有练习。" }) >= 0.9);
  assert.ok(fuzzyMatchScore("近代史", { text: "史纲的平时作业写在课程大纲里。" }) >= 0.9);
  assert.equal(fuzzyMatchScore("近代史选哪个老师", { text: "高等数学老师每周有练习。" }), 0);
});

test("scores remain bounded and only-intent queries can match an event synonym", () => {
  assert.ok(fuzzyMatchScore("下班", { text: "快递站已经关门。" }) > 0);
  assert.equal(fuzzyMatchScore("", { text: "快递站8点关门" }), 0);
  assert.equal(fuzzyMatchScore("实习", {}), 0);
  for (const query of ["实习", "快递站几点关门", "打印多少钱", "近代史", "下班"]) {
    for (const text of ["", "实习安排", "快递站晚上8点下班", "打印免费", "图书馆在哪？"]) {
      const score = fuzzyMatchScore(query, { text });
      assert.ok(Number.isFinite(score) && score >= 0 && score <= 1);
    }
  }
});
