import test from "node:test";
import assert from "node:assert/strict";
import { normalizeFeedMedia } from "../lib/feed-media.mjs";
import { buildResearchEvidence, buildRankedSourceAnswer } from "../lib/answer-engine.mjs";

const realImage = "https://d040779c2cd49.cdn.sohucs.com/pic/20260629/fixture-1.jpg";
const now = Date.parse("2026-12-29T12:00:00+08:00");

test("the observed core-strength comment's picUrl and picCount remain explicitly unread media", () => {
  const media = normalizeFeedMedia({ feedId: "fixture-5", commentId: "fixture-7", content: "上课做一些训练", picCount: 1, picUrl: realImage });
  assert.deepEqual(media, { images: [{ url: realImage, kind: "image" }], imageCount: 1, imageTextStatus: "unread" });
  assert.equal(Object.hasOwn(media, "text"), false);
});

test("only the item's own observed media fields are parsed; avatars, parent images and guessed lists do not become its attachments", () => {
  assert.deepEqual(normalizeFeedMedia({ picCount: 0, picUrl: "", avatar: realImage, originFeedInfo: { picUrl: realImage, picCount: 1 }, images: [realImage], pictures: [realImage] }), { images: [], imageCount: 0, imageTextStatus: "unread" });
  assert.deepEqual(normalizeFeedMedia(null), { images: [], imageCount: 0, imageTextStatus: "unread" });
  const preview = normalizeFeedMedia({ picCount: 3, picUrl: realImage });
  assert.equal(preview.imageCount, 3); assert.equal(preview.images.length, 1, "the platform supplied a single preview, not all three images");
});

test("untrusted media rejects scripts, private literal addresses, internal names and embedded credentials", () => {
  for (const picUrl of ["javascript:alert(1)", "data:image/png;base64,abc", "file:///tmp/a.png", "http://example.com/a.jpg", "https://localhost/a.jpg", "https://127.0.0.1/a.jpg", "https://[::1]/a.jpg", "https://service.internal/a.jpg", "https://api.local/a.jpg", "https://user:password@example.com/a.jpg", "https://example.com:8443/a.jpg", ` ${realImage}`, `${realImage}\n`, "https://example.com\\@localhost/a.jpg"]) {
    assert.deepEqual(normalizeFeedMedia({ picCount: 1, picUrl }).images, [], picUrl);
  }
  assert.equal(normalizeFeedMedia({ picCount: -1, picUrl: realImage }).imageCount, 1);
  assert.equal(normalizeFeedMedia({ picCount: 1e9 }).imageCount, 0);
});

test("merged evidence keeps each comment's own image and unread status without attributing it to another author", () => {
  const parent = "问问核心力量上课内容和期末考核[蹭心][蹭心]";
  const common = { feedId: "fixture-5", parentContent: parent, time: "2026/06/29", url: "https://hy.sns.sohu.com/?feedDetail=fixture-5" };
  const evidence = buildResearchEvidence({ query: "核心力量期末考什么", school: "示例大学", now, relatedQueries: ["核心力量"], items: [
    { ...common, commentId: "fixture-7", author: "同学甲", content: "上课做一些训练", ...normalizeFeedMedia({ picCount: 1, picUrl: realImage }) },
    { ...common, commentId: "another", author: "同学乙", content: "核心力量的女生可以选跳绳。", ...normalizeFeedMedia({ picCount: 0, picUrl: "" }) },
  ] });
  assert.equal(evidence.sources.length, 1);
  const source = evidence.sources[0];
  assert.deepEqual(source.images, [{ url: realImage, kind: "image" }]); assert.equal(source.imageCount, 1); assert.equal(source.imageTextStatus, "unread");
  const first = source.statements.find(statement => statement.commentId === "fixture-7");
  const second = source.statements.find(statement => statement.commentId === "another");
  assert.equal(first.author, "同学甲"); assert.deepEqual(first.images, [{ url: realImage, kind: "image" }]);
  assert.deepEqual(second.images, []); assert.equal(second.imageCount, 0);
  assert.equal(first.text, "上课做一些训练", "image text is never invented or OCR'ed by this adapter");
  assert.equal(source.text.includes("多少个及格"), false);
});

test("an image-only reply remains a traceable unread attachment without acquiring an invented answer", () => {
  const evidence = buildResearchEvidence({ query: "核心力量期末考什么", school: "示例大学", now, items: [{
    feedId: "image-only", commentId: "picture", content: "", parentContent: "核心力量期末考什么？", time: "2026/06/29",
    url: "https://hy.sns.sohu.com/?feedDetail=image-only", ...normalizeFeedMedia({ picCount: 1, picUrl: realImage }),
  }] });
  assert.equal(evidence.sources.length, 1);
  assert.equal(evidence.sources[0].text, ""); assert.equal(evidence.sources[0].answerText, ""); assert.equal(evidence.sources[0].directAnswer, false);
  assert.equal(evidence.sources[0].statements[0].imageTextStatus, "unread");
  assert.equal(buildRankedSourceAnswer(evidence, { now }).lead, null);
});
