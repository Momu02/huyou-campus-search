import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { loadEnv, getAiConfig, publicAiConfig, editableAiConfig, normalizeAiSettings, loadAiSettings, saveAiSettings } from "./lib/config.mjs";
import { buildEvidence, buildResearchEvidence, buildLocalAnswer } from "./lib/answer-engine.mjs";
import { generateAiAnswer, testAiConnection, analyzeAiResearch } from "./lib/ai.mjs";
import { planFuzzyQueries, fuzzyMatchScore } from "./lib/query.mjs";
import { demoSearch } from "./lib/demo.mjs";
import { runResearch } from "./lib/research.mjs";
import { normalizeFeedMedia } from "./lib/feed-media.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadEnv(__dirname);
const PUBLIC_DIR = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 4317);
const HOST = process.env.HOST || "127.0.0.1";
const PRODUCTION = process.env.APP_ENV === "production";
const TRUST_PROXY = PRODUCTION && process.env.TRUST_PROXY === "true";
let shuttingDown = false;
const AI_CONFIG_PATH = process.env.AI_CONFIG_PATH || path.join(__dirname, "data", "ai-config.local.json");
let AI_CONFIG = loadAiSettings(AI_CONFIG_PATH, getAiConfig());
let aiVersion = 0;
let activeAiTest = false;
const researchJobs = new Map();
let activeResearch = 0;
const KNOWLEDGE_PATH = path.join(__dirname, "data", "knowledge.json");
const searchCache = new Map();
const feedRequests = new Map();
const contexts = new Map();
const CONTEXT_TTL_MS = 15 * 60 * 1000;
const LOAD_LIMIT = 100;
const GROUP_PAGE_LIMIT = 5;
const MAX_PAGE = 10_000;
const KEYWORD_QUERY_LIMIT = 4;
let activeAi = 0;

const APP = {
  appid: Number(process.env.HUYOU_APP_ID || 0),
  appKeyVs: process.env.HUYOU_APP_KEY_VERSION || "",
  appKey: process.env.HUYOU_APP_KEY || "",
  pAppId: process.env.HUYOU_PLATFORM_APP_ID || "",
};
const UPSTREAM_CONFIGURED = Number.isSafeInteger(APP.appid) && APP.appid > 0
  && Boolean(APP.appKey && APP.appKeyVs && APP.pAppId);
const BASE_CS = "https://cs-ol.sns.sohu.com";
const REQUEST_TIMEOUT_MS = 15_000;
const circleCache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

// Results are short-lived process memory, never a persistent community archive.
// Sweep even when no further visitor requests arrive after a search.
const memorySweep = setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of contexts) if (now - entry.at > CONTEXT_TTL_MS) contexts.delete(id);
  for (const [key, entry] of searchCache) if (now - entry.at > 90_000) searchCache.delete(key);
  for (const [key, entry] of circleCache) if (now - entry.at > CACHE_TTL_MS) circleCache.delete(key);
  for (const [id, job] of researchJobs) if (now - job.at > CONTEXT_TTL_MS) {
    stopResearch(job, "检索任务已过期，请重新提问");
    researchJobs.delete(id);
  }
}, 30_000);
memorySweep.unref();

const SEARCH_TYPES = new Map([
  ["8", "全部"],
  ["2", "动态"],
  ["4", "集市"],
  ["5", "组局"],
  ["6", "评分"],
  ["7", "招人"],
]);

function md5(value) {
  return createHash("md5").update(value, "utf8").digest("hex");
}

function newNonce() {
  let value = Date.now().toString(16);
  while (value.length < 32) {
    value += Math.random().toString(16).slice(2);
  }
  return value.slice(0, 32);
}

function jsString(value) {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  return String(value);
}

function buildHeaders() {
  return {
    "Content-Type": "application/x-www-form-urlencoded",
    "S-PID": "",
    "S-PPID": "",
    "S-VS": APP.appKeyVs,
    "S-CID": "",
    gid: "",
    token: "",
    "P-APPID": APP.pAppId,
    appid: String(APP.appid),
    "s-nonce": newNonce(),
    flyer: String(Date.now()),
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    Accept: "application/json, text/plain, */*",
  };
}

function signParams(input, headers) {
  const out = { ...(input || {}) };
  if (out.sig) return out;

  out.flyer = Date.now();
  out.appid = APP.appid;
  out.app_key_vs = APP.appKeyVs;

  const pairs = [];
  for (const key of Object.keys(out)) {
    const value = out[key];
    if (value === null || value === undefined) {
      delete out[key];
      continue;
    }
    pairs.push(`${key}=${jsString(value)}`);
  }

  const nonce = headers["s-nonce"];
  if (nonce) {
    pairs.push(`s-nonce=${nonce}`);
    pairs.push(`S-VS=${headers["S-VS"]}`);
  }

  pairs.sort();
  pairs.push(APP.appKey);
  out.sig = md5(pairs.join(""));
  return out;
}

async function signedGet(apiPath, params = {}) {
  if (!UPSTREAM_CONFIGURED) {
    const error = new Error("尚未配置获准使用的上游接口凭据。请参阅安装文档配置 HUYOU_* 环境变量，或先使用演示模式。");
    error.status = 503; error.code = "UPSTREAM_NOT_CONFIGURED"; throw error;
  }
  const headers = buildHeaders();
  const signed = signParams(params, headers);
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(signed)) {
    query.set(key, jsString(value));
  }

  const response = await fetch(`${BASE_CS}${apiPath}?${query.toString()}`, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`上游返回非 JSON（HTTP ${response.status}）`);
  }

  if (!response.ok || !payload || typeof payload !== "object") {
    throw new Error(`上游请求失败（HTTP ${response.status}）`);
  }
  if (Number(payload.status) !== 100000) {
    // Upstream descriptions can echo request data or credentials. Keep them
    // out of browser responses and logs.
    const code = Number(payload.status);
    throw new Error(`上游接口暂不可用（状态 ${Number.isFinite(code) ? code : "未知"}），请检查获准使用的凭据和平台服务状态。`);
  }
  return payload.data || {};
}

function maybeInt(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeCircle(raw) {
  const logo = raw.circleLogo && typeof raw.circleLogo === "object" ? raw.circleLogo.url : raw.circleLogo;
  return {
    circleId: String(raw.circleId || raw.id || ""),
    name: String(raw.circleName || raw.name || ""),
    feedCount: maybeInt(raw.feedCount ?? raw.feedNum ?? raw.feeds),
    userCount: maybeInt(raw.userCount ?? raw.userNum ?? raw.members),
    logo: logo || null,
    url: raw.circleId ? `https://hy.sns.sohu.com/circle/${raw.circleId}` : "",
  };
}

async function searchCircles(school, force = false) {
  const key = school.trim().toLowerCase();
  const cached = circleCache.get(key);
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.items;
  }

  const data = await signedGet("/v8/circle/suggest/search", {
    query: school.trim(),
    page_index: 1,
  });
  const items = (Array.isArray(data.circleList) ? data.circleList : [])
    .map(normalizeCircle)
    .filter((item) => item.circleId && item.name)
    .slice(0, 20);

  circleCache.set(key, { at: Date.now(), items });
  if (circleCache.size > 200) {
    const oldest = circleCache.keys().next().value;
    circleCache.delete(oldest);
  }
  return items;
}

function chooseCircle(circles, school) {
  const normalized = school.trim().toLowerCase();
  return (
    circles.find((item) => item.name.trim().toLowerCase() === normalized) ||
    (circles.length === 1 ? circles[0] : null)
  );
}

function stripTags(value) {
  return String(value || "")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function formatTime(score) {
  const numeric = Number(score);
  const timestamp = numeric < 100_000_000_000 ? numeric * 1000 : numeric;
  if (!Number.isFinite(timestamp) || timestamp < Date.UTC(2000, 0, 1) || timestamp > Date.now() + 86_400_000) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function normalizeFeed(raw) {
  const highlight = raw.highlight?.content?.h5Style || raw.highlight?.content?.appStyle || "";
  const parent = raw.originFeedInfo && typeof raw.originFeedInfo === "object" ? raw.originFeedInfo : null;
  const commentId = String(raw.commentId || "");
  return {
    feedId: String(raw.feedId || ""),
    commentId,
    kind: commentId ? "评论" : "动态",
    author: String(raw.userName || "匿名用户"),
    avatar: String(raw.avatar || ""),
    content: String(raw.content || ""),
    highlightedText: stripTags(highlight || raw.content),
    parentContent: parent ? String(parent.content || "") : "",
    score: raw.score ?? null,
    time: formatTime(raw.score),
    commentCount: maybeInt(raw.originFeedCommentCount ?? raw.commentCount) || 0,
    url: raw.feedId ? `https://hy.sns.sohu.com/?feedDetail=${raw.feedId}` : "",
    ...normalizeFeedMedia(raw),
  };
}

async function searchFeeds(circleId, query, page, searchType) {
  const data = await signedGet("/circle/search/feed/v22", {
    circle_id: circleId,
    query,
    page_index: page,
    size: 20,
    search_type: searchType,
  });
  const pageInfo = data.pageInfo && typeof data.pageInfo === "object" ? data.pageInfo : {};
  return {
    items: (Array.isArray(data.feedList) ? data.feedList : []).map(normalizeFeed),
    pageInfo: {
      hasMore: Boolean(pageInfo.hasMore),
      totalCount: maybeInt(pageInfo.totalCount),
      pageIndex: maybeInt(pageInfo.pageIndex) || page,
    },
    tabs: Array.isArray(data.tabList)
      ? data.tabList.map((tab) => ({ name: String(tab.tabName || ""), type: Number(tab.tabType) }))
      : [],
  };
}

function loadKnowledge() {
  try {
    const text = fs.readFileSync(KNOWLEDGE_PATH, "utf8").replace(/^\uFEFF/, "");
    if (text.length > 2_000_000) throw new Error("too large");
    const entries = JSON.parse(text);
    if (!Array.isArray(entries)) throw new Error("not an array");
    return { entries: entries.filter(entry => entry && typeof entry === "object").slice(0, 1000), warning: "" };
  } catch {
    return { entries: [], warning: "校园资料库未加载，请检查 data/knowledge.json 的 JSON 数组格式。社区搜索仍可使用。" };
  }
}

async function cachedSearchFeeds(circleId, query, page, searchType) {
  const key = JSON.stringify([circleId, query, page, searchType]);
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < 90_000) return cached.result;
  if (feedRequests.has(key)) return feedRequests.get(key);
  const pending = searchFeeds(circleId, query, page, searchType).then(result => {
    searchCache.set(key, { at: Date.now(), result });
    if (searchCache.size > 100) searchCache.delete(searchCache.keys().next().value);
    return result;
  }).finally(() => feedRequests.delete(key));
  feedRequests.set(key, pending);
  return pending;
}

function answerPayload(result, { query, school, knowledge, demo = false, warning = "", searchedQuery = query, windowStartPage = result.page || 1, pageCount = 1, keywordState = null }) {
  const evidence = result.matching?.mode === "fuzzy"
    ? buildResearchEvidence({ query, school, items: result.items, knowledge, relatedQueries: result.matching.queries, maxSources: 120 })
    : buildEvidence({ query, school, items: result.items, knowledge, maxSources: 120 });
  const answer = buildLocalAnswer(evidence);
  const searchId = randomUUID();
  const currentPage = result.page || 1;
  const coverage = {
    totalCount: result.pageInfo?.totalCount ?? null,
    loadedCount: result.items.length,
    pageCount,
    currentPage,
    windowStartPage,
    canLoadMore: !demo && Boolean(result.circle?.circleId) && Boolean(result.pageInfo?.hasMore) && currentPage < MAX_PAGE,
    loadLimit: LOAD_LIMIT,
    nextStartsNewGroup: result.items.length >= LOAD_LIMIT || pageCount >= GROUP_PAGE_LIMIT,
    answerSourceCount: evidence.sources.length,
  };
  const payload = { ...result, searchId, evidence, answer, demo, warning, searchedQuery, coverage };
  const context = { query, school, knowledge, evidence, answer, result, response: payload, at: Date.now(), demo, searchedQuery, warning, keywordState, aiPromise: null, aiResult: null, morePromise: null, moreResult: null };
  for (const [id, item] of contexts) if (Date.now() - item.at > CONTEXT_TTL_MS) contexts.delete(id);
  contexts.set(searchId, context);
  if (contexts.size > 120) contexts.delete(contexts.keys().next().value);
  return payload;
}

function searchItemKey(item) {
  return item.feedId ? `${item.feedId}:${item.commentId || ""}` : JSON.stringify([item.url, item.author, item.content]);
}

function mergeSearchItems(previous, incoming, query = "", limit = LOAD_LIMIT) {
  const unique = new Map();
  for (const item of [...previous, ...incoming]) {
    const key = searchItemKey(item);
    const existing = unique.get(key);
    const matchedQueries = [...new Set([...(existing?.matchedQueries || []), ...(item.matchedQueries || [])])];
    if (!existing) unique.set(key, { ...item, matchedQueries });
    else existing.matchedQueries = matchedQueries;
  }
  const items = [...unique.values()];
  if (!query) return items.slice(0, limit);
  const timestamp = item => {
    const value = Number(item.score) || 0;
    return value && value < 100_000_000_000 ? value * 1000 : value;
  };
  return items.map(item => ({ ...item, matchScore: fuzzyMatchScore(query, { text: item.content, context: item.parentContent }) }))
    .filter(item => item.matchScore > 0)
    .sort((left, right) => right.matchScore - left.matchScore || timestamp(right) - timestamp(left))
    .slice(0, limit);
}

function keywordMatching(state, items) {
  return {
    mode: "fuzzy", queries: state.directions.map(direction => direction.query), loadedCount: items.length,
    limited: state.directions.some(direction => direction.hasMore || direction.error),
    originalTotalCount: state.directions.find(direction => direction.query === state.original)?.totalCount ?? null,
    directions: state.directions.map(({ nextPage, ...direction }) => direction),
    notes: ["原词与相关短词分别检索，合并去重后按问题和原帖上下文的相关程度排序；不同关键词的命中数未相加。", "仅包含平台搜索返回的内容，未展开全部主帖回复。"],
  };
}

async function searchKeywordRound(circleId, query, page, searchType, previous = null) {
  const planned = previous ? [] : planFuzzyQueries(query, { limit: KEYWORD_QUERY_LIMIT }).queries;
  const directions = previous ? previous.directions.map(direction => ({ ...direction }))
    : [{ query, purpose: "查找输入的原词或原句", kind: "original" }, ...planned.filter(direction => direction.kind !== "original" && direction.query !== query)].slice(0, KEYWORD_QUERY_LIMIT).map(direction => ({
      ...direction, nextPage: page, pageCount: 0, loadedCount: 0, totalCount: null, hasMore: true, error: "",
    }));
  const active = directions.filter(direction => direction.hasMore && direction.nextPage <= MAX_PAGE);
  const fetched = await Promise.allSettled(active.map(direction => cachedSearchFeeds(circleId, direction.query, direction.nextPage, searchType)));
  if (fetched.length && fetched.every(entry => entry.status === "rejected")) throw fetched[0].reason;
  let tabs = [];
  const incoming = [];
  for (let index = 0; index < active.length; index++) {
    const direction = active[index];
    const fetchedPage = fetched[index];
    if (fetchedPage.status === "rejected") {
      direction.error = "此关键词暂时无法获取结果，后续加载可重试";
      continue;
    }
    const result = fetchedPage.value;
    const items = result.items.slice(0, 20);
    incoming.push(...items.map(item => ({ ...item, matchedQueries: [direction.query] })));
    direction.pageCount++;
    direction.loadedCount += items.length;
    direction.totalCount = result.pageInfo.totalCount ?? direction.totalCount;
    direction.hasMore = Boolean(result.pageInfo.hasMore) && direction.nextPage < MAX_PAGE;
    direction.nextPage++;
    direction.error = "";
    if (!tabs.length && result.tabs.length) tabs = result.tabs;
  }
  const state = { original: query, directions, baseWarning: previous?.baseWarning || "" };
  return {
    state, incoming, tabs,
    pageInfo: { hasMore: directions.some(direction => direction.hasMore), totalCount: directions.length === 1 ? directions[0].totalCount : null, pageIndex: page },
    warning: directions.some(direction => direction.error) ? "部分关键词补充检索暂不可用，已保留成功获取的结果；加载更多可重试。" : "",
  };
}

async function handleMore(res, url) {
  const context = contexts.get(getParam(url, "searchId"));
  if (!context || Date.now() - context.at > CONTEXT_TTL_MS) {
    sendJson(res, 410, { error: "本次检索已过期，请重新搜索后继续加载" }); return;
  }
  if (context.moreResult) { sendJson(res, 200, context.moreResult); return; }
  if (!context.response.coverage.canLoadMore) { sendJson(res, 200, context.response); return; }
  if (!context.morePromise) {
    context.morePromise = (async () => {
      const nextPage = context.response.coverage.currentPage + 1;
      const startsNewGroup = context.response.coverage.nextStartsNewGroup;
      // One click advances each live keyword by one page, at most four pages.
      // The previous context stays immutable so failures can retry the same ID.
      const keyword = context.keywordState
        ? await searchKeywordRound(context.result.circle.circleId, context.query, nextPage, context.result.searchType, context.keywordState)
        : null;
      const next = keyword || await cachedSearchFeeds(context.result.circle.circleId, context.searchedQuery, nextPage, context.result.searchType);
      const items = mergeSearchItems(startsNewGroup ? [] : context.result.items, keyword ? keyword.incoming : next.items,
        keyword ? context.query : "", keyword ? LOAD_LIMIT + KEYWORD_QUERY_LIMIT * 20 : LOAD_LIMIT);
      const result = {
        ...context.result,
        items,
        page: nextPage,
        pageInfo: keyword ? next.pageInfo : { ...next.pageInfo, totalCount: next.pageInfo.totalCount ?? context.result.pageInfo?.totalCount ?? null },
        tabs: next.tabs.length ? next.tabs : context.result.tabs,
        ...(keyword ? { matching: keywordMatching(keyword.state, items) } : {}),
      };
      context.moreResult = answerPayload(result, {
        query: context.query, school: context.school, knowledge: context.knowledge,
        searchedQuery: context.searchedQuery,
        warning: keyword ? [keyword.state.baseWarning, keyword.warning].filter(Boolean).join(" ") : context.warning,
        windowStartPage: startsNewGroup ? nextPage : context.response.coverage.windowStartPage,
        pageCount: startsNewGroup ? 1 : context.response.coverage.pageCount + 1,
        keywordState: keyword?.state || null,
      });
      return context.moreResult;
    })().finally(() => { context.morePromise = null; });
  }
  sendJson(res, 200, await context.morePromise);
}

async function readJson(req, limit = 4096) {
  if (!String(req.headers["content-type"] || "").startsWith("application/json")) {
    const error = new Error("请求必须使用 application/json"); error.status = 415; throw error;
  }
  let body = "";
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) { const error = new Error("请求内容过大"); error.status = 413; throw error; }
    body += chunk.toString("utf8");
  }
  try { return JSON.parse(body); }
  catch { const error = new Error("请求 JSON 格式有误"); error.status = 400; throw error; }
}

function localSettingsAllowed(req, url) {
  const address = req.socket.remoteAddress || "";
  const localPeer = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
  const loopbackBind = ["localhost", "127.0.0.1", "::1"].includes(HOST);
  return !PRODUCTION && !AI_CONFIG.managed && loopbackBind && localPeer
    && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

function safeAiConfig(req, url) {
  const localSettings = localSettingsAllowed(req, url);
  return { ...publicAiConfig(AI_CONFIG), localSettings, managed: !localSettings };
}

function requireAiConsent(input) {
  if (input?.aiConsent !== true) {
    const error = new Error("使用 AI 前，请明确同意将问题和经过基础脱敏的相关文字发送至此部署配置的模型服务商。基础脱敏不保证移除所有个人信息。");
    error.status = 403; error.code = "AI_CONSENT_REQUIRED"; throw error;
  }
}

async function handleAnswer(req, res) {
  const input = await readJson(req);
  requireAiConsent(input);
  const context = contexts.get(input?.searchId);
  if (!context || Date.now() - context.at > CONTEXT_TTL_MS) {
    sendJson(res, 410, { error: "本次检索已过期，请重新搜索后再整理答案" }); return;
  }
  const fallback = warning => ({ answer: context.answer, assessment: context.evidence.assessment, warning });
  const selectedConfig = AI_CONFIG;
  if (!selectedConfig.enabled) { sendJson(res, 200, fallback("AI 尚未配置，当前展示本地证据摘录。")); return; }
  if (!context.evidence.sources.length) { sendJson(res, 200, fallback("没有可引用的检索资料，未调用 AI。")); return; }
  const version = aiVersion;
  const owner = "operator";
  const config = selectedConfig;
  context.aiByOwner ||= new Map();
  if (!context.aiByOwner.has(owner)) context.aiByOwner.set(owner, {});
  const cache = context.aiByOwner.get(owner);
  if (cache.aiVersion !== version) {
    if (cache.aiPromise || cache.starting) { sendJson(res, 429, { error: "此资料正在整理，请稍后再试" }); return; }
    cache.aiVersion = version;
    cache.aiResult = null;
  }
  if (cache.aiResult) { sendJson(res, 200, cache.aiResult); return; }
  if (cache.starting) { sendJson(res, 429, { error: "此资料正在整理，请稍后再试" }); return; }
  if (!cache.aiPromise) {
    if (activeAi >= 2) { sendJson(res, 200, fallback("AI 正忙，请稍后重试。当前保留本地证据摘录。")); return; }
    activeAi++;
    cache.starting = true;
    const promise = generateAiAnswer(config, context).then(async answer => {
      if (version !== aiVersion) return fallback("AI 配置已变更，请重新开启 AI 整理。当前保留本地证据摘录。");
      cache.aiResult = { answer, assessment: context.evidence.assessment };
      return cache.aiResult;
    }).catch(error => {
      const message = error?.name === "TimeoutError" || error?.name === "AbortError" ? "AI 请求超时" : error?.message === "fetch failed" ? "AI 服务连接失败，请检查网络或 Ollama 是否已启动" : error?.message || "AI 服务暂不可用";
      return fallback(`${message}；已保留本地证据摘录。`);
    }).finally(() => {
      activeAi--; if (cache.aiPromise === promise) cache.aiPromise = null;
    });
    cache.aiPromise = promise;
    cache.starting = false;
  }
  sendJson(res, 200, await cache.aiPromise);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function getParam(url, key) {
  return (url.searchParams.get(key) || "").trim();
}

function parsePositiveInt(value, fallback, max) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function serveStatic(res, pathname) {
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  const filePath = path.resolve(PUBLIC_DIR, relative);
  if (!filePath.startsWith(`${path.resolve(PUBLIC_DIR)}${path.sep}`)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.stat(filePath, (error, stat) => {
    if (error || !stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    if (path.extname(filePath) === ".html") {
      fs.readFile(filePath, "utf8", (readError, html) => {
        if (readError) { res.writeHead(500); res.end("Unable to load page"); return; }
        // Version assets by their contents. Shared caches may otherwise serve old
        // CSS or JS alongside fresh HTML, breaking layout and search behavior.
        const versioned = html.replace(/(href|src)="(\/[a-zA-Z0-9_-]+\.(?:css|js))"/gu, (original, attr, asset) => {
          try {
            const content = fs.readFileSync(path.join(PUBLIC_DIR, asset.slice(1)));
            const version = createHash("sha256").update(content).digest("hex").slice(0, 16);
            return `${attr}="${asset}?v=${version}"`;
          } catch { return original; }
        });
        res.writeHead(200, { "Content-Type": MIME_TYPES[".html"], "Cache-Control": "no-store" });
        res.end(versioned);
      });
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

function publicResearchJob(job) {
  const { jobId, status, stageLabel, plan, searches, progress, result, error } = job;
  return { jobId, status, stageLabel, plan, searches, progress, ...(result ? { result } : {}), ...(error ? { error } : {}) };
}

function stopResearch(job, reason = "") {
  if (!["planning", "searching", "analyzing"].includes(job.status)) return;
  job.cancelled = true;
  job.status = reason ? "failed" : "cancelled";
  job.stageLabel = reason ? "本次检索已停止" : "已取消检索";
  if (reason) job.error = reason;
  if (job.result?.research?.analysisStatus === "pending") {
    job.result.research = { ...job.result.research, analysisStatus: "failed" };
    job.result.answer = { ...job.result.answer, analysisStatus: "failed", analysisError: reason || "补充分析已停止，来源线索仍可查看。" };
  }
  job.controller.abort();
}

async function handleResearch(req, res, url) {
  if ((!PRODUCTION && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) || req.headers["sec-fetch-site"] === "cross-site") {
    sendJson(res, 403, { error: "AI 检索仅允许通过本机页面访问" }); return;
  }
  if (url.pathname === "/api/research/retry") { await retryResearchAnalysis(req, res); return; }
  if (req.method === "GET" || url.pathname === "/api/research/cancel") {
    const id = req.method === "GET" ? getParam(url, "jobId") : (await readJson(req))?.jobId;
    const job = researchJobs.get(id);
    if (!job || Date.now() - job.at > CONTEXT_TTL_MS) { sendJson(res, 410, { error: "本次 AI 检索已过期，请重新提问" }); return; }
    if (url.pathname === "/api/research/cancel") { stopResearch(job); }
    sendJson(res, 200, publicResearchJob(job)); return;
  }
  const input = await readJson(req, 8192);
  requireAiConsent(input);
  if (!input || typeof input !== "object" || Array.isArray(input)) { sendJson(res, 400, { error: "请填写学校和问题" }); return; }
  const readText = key => typeof input[key] === "string" ? input[key].trim() : "";
  const query = readText("query");
  const school = readText("school");
  const circleId = readText("circleId");
  const circleName = readText("circleName");
  const searchType = readText("searchType") || "8";
  if (!query || query.length > 500 || (!school && !circleId) || school.length > 80 || circleName.length > 80 || (circleId && !/^\d{1,30}$/.test(circleId)) || !SEARCH_TYPES.has(searchType)) {
    sendJson(res, 400, { error: "请填写有效的学校和问题（问题最多 500 字）" }); return;
  }
  const selectedConfig = AI_CONFIG;
  const requestKey = randomUUID();
  if (!selectedConfig.enabled) { sendJson(res, 409, { error: "请先在设置中配置 AI 服务，再使用 AI 检索与分析", code: "AI_NOT_CONFIGURED" }); return; }
  if (activeResearch >= 2) { sendJson(res, 429, { error: "当前有其他 AI 检索正在进行，请稍后再试" }); return; }
  const knowledge = loadKnowledge();
  let resolvedFromSchool = false;
  let circle = circleId ? { circleId, name: circleName || school || "已选圈子", url: `https://hy.sns.sohu.com/circle/${circleId}` } : null;
  if (!circle) {
    const circles = await searchCircles(school);
    circle = chooseCircle(circles, school);
    resolvedFromSchool = Boolean(circle);
    if (!circle && !circles.length && knowledge.entries.some(entry => entry.school === school)) circle = { circleId: "", name: school, url: "" };
    if (!circle) { sendJson(res, 200, { needSelection: true, circles, query, page: 1, searchType }); return; }
  }
  // A tree-hole circle may use a nickname. Only link a formal-school knowledge
  // namespace after the school's circle lookup confirms that exact circle ID.
  let researchSchool = circle.name;
  let schoolWarning = "";
  if (school && school !== circle.name && knowledge.entries.some(entry => entry.school === school)) {
    let verified = resolvedFromSchool;
    if (!verified) {
      try { verified = (await searchCircles(school)).some(entry => entry.circleId === circle.circleId); }
      catch { /* Without confirmation, keep the explicitly selected circle isolated. */ }
    }
    if (verified) researchSchool = school;
    else schoolWarning = "未能确认所选圈子与学校资料库的对应关系，未混入该校名下的本地记录。";
  }
  // Resolving a circle awaited I/O; recheck the job budget before starting work.
  if (!selectedConfig.enabled) { sendJson(res, 409, { error: "AI 服务配置已关闭，请重新配置后再检索", code: "AI_NOT_CONFIGURED" }); return; }
  if (activeResearch >= 2) { sendJson(res, 429, { error: "当前有其他 AI 检索正在进行，请稍后再试" }); return; }
  activeResearch++;
  const controller = new AbortController();
  const config = { ...selectedConfig, signal: controller.signal };
  const version = aiVersion;
  const jobId = randomUUID();
  const job = { jobId, status: "planning", stageLabel: "理解问题，制定检索计划", plan: null, searches: [], progress: { completedQueries: 0, totalQueries: 0, loadedCount: 0 }, at: Date.now(), cancelled: false, controller, runVersion: 1 };
  job.requestKey = requestKey;
  for (const [id, item] of researchJobs) if (Date.now() - item.at > CONTEXT_TTL_MS) researchJobs.delete(id);
  researchJobs.set(jobId, job);
  if (researchJobs.size > 40) {
    const finished = [...researchJobs].find(([, item]) => !["planning", "searching", "analyzing"].includes(item.status));
    if (finished) researchJobs.delete(finished[0]);
  }
  const generation = job.runVersion;
  function check() {
    if (generation !== job.runVersion) { const error = new Error("任务已更新"); error.name = "AbortError"; throw error; }
    if (job.cancelled) { const error = new Error(job.error || "已取消本次检索"); error.name = "AbortError"; throw error; }
    if (version !== aiVersion) throw new Error("AI 配置已变更，请重新发起检索");
  }
  void runResearch({
    config, query, school: researchSchool, circle, knowledge: knowledge.entries, searchType,
    search: (id, term, page, type) => id ? cachedSearchFeeds(id, term, page, type) : Promise.resolve({ items: [], pageInfo: { hasMore: false, totalCount: 0 } }),
    update: fields => {
      check();
      if (fields.result) fields = { ...fields, result: { ...fields.result, warning: [fields.result.warning, knowledge.warning, schoolWarning].filter(Boolean).join(" ") } };
      Object.assign(job, fields);
    }, check,
  }).then(async result => {
    check();
    result.warning = [result.warning, knowledge.warning, schoolWarning].filter(Boolean).join(" ");
    job.result = result;
    check();
    job.status = "complete";
    job.stageLabel = "检索与分析完成";
  }).catch(error => {
    if (job.cancelled || generation !== job.runVersion) return;
    if (error.partialResult) {
      job.result = error.partialResult;
      job.result.warning = [job.result.warning, knowledge.warning, schoolWarning].filter(Boolean).join(" ");
    }
    job.status = "failed";
    job.stageLabel = "本次检索未完成";
    job.error = error?.message || "AI 检索暂不可用，请稍后重试";
  }).finally(() => { activeResearch--; });
  sendJson(res, 202, { jobId });
}

async function retryResearchAnalysis(req, res) {
  const input = await readJson(req);
  requireAiConsent(input);
  const job = researchJobs.get(input?.jobId);
  if (!job || Date.now() - job.at > CONTEXT_TTL_MS) { sendJson(res, 410, { error: "本次检索已过期，请重新提问" }); return; }
  const selectedConfig = AI_CONFIG;
  if (!selectedConfig.enabled) { sendJson(res, 409, { error: "请先配置 AI 服务再重试分析", code: "AI_NOT_CONFIGURED" }); return; }
  if (["planning", "searching", "analyzing"].includes(job.status)) { sendJson(res, 409, { error: "此任务正在进行，请稍后再试" }); return; }
  if (!job.result?.evidence?.sources?.length || job.result.research?.analysisStatus !== "failed") { sendJson(res, 409, { error: "没有可复用的待分析资料，请重新发起检索" }); return; }
  if (activeResearch >= 2) { sendJson(res, 429, { error: "AI 检索正在忙，请稍后重试" }); return; }
  activeResearch++;
  job.controller = new AbortController();
  job.cancelled = false;
  job.runVersion++;
  job.status = "analyzing";
  job.stageLabel = "使用已取得的资料重新分析";
  delete job.error;
  const generation = job.runVersion;
  const version = aiVersion;
  const config = { ...selectedConfig, signal: job.controller.signal };
  const result = job.result;
  result.answer = { ...result.answer, analysisStatus: "pending" };
  delete result.answer.analysisError;
  delete result.answer.serviceError;
  result.research = { ...result.research, analysisStatus: "pending" };
  function current() { return !job.cancelled && generation === job.runVersion && version === aiVersion; }
  void analyzeAiResearch(config, { query: result.query, school: result.evidence.school, evidence: result.evidence, plan: result.research.plan, searches: result.research.searches }).then(async answer => {
    if (!current()) return;
    result.answer = answer;
    result.research = { ...result.research, analysisStatus: "completed", analysisSourceCount: answer.sourceCount || 0, limited: result.research.limited || Boolean(answer.wasTruncated) };
    job.status = "complete";
    job.stageLabel = "检索与分析完成";
  }).catch(error => {
    if (!current()) return;
    job.status = "failed";
    job.stageLabel = "资料已保留，分析未完成";
    job.error = error.message || "AI 分析暂不可用，请稍后重试";
    result.answer = { ...result.answer, analysisStatus: "failed", analysisError: job.error };
    result.research = { ...result.research, analysisStatus: "failed" };
  }).finally(() => { activeResearch--; });
  sendJson(res, 202, { jobId: job.jobId });
}

async function handleApi(req, res, url) {
  if (url.pathname === "/api/health") {
    sendJson(res, 200, { ok: true, service: "huyou-campus-search-web", release: process.env.APP_RELEASE || "" });
    return;
  }

  if (url.pathname === "/api/config") {
    const knowledge = loadKnowledge();
    sendJson(res, 200, { ai: safeAiConfig(req, url), upstream: { configured: UPSTREAM_CONFIGURED, setupRequired: !UPSTREAM_CONFIGURED }, knowledge: { count: knowledge.entries.length, warning: knowledge.warning }, demoAvailable: true, deployment: { production: PRODUCTION } });
    return;
  }

  if (url.pathname === "/api/ai/config" || url.pathname === "/api/ai/test") {
    if (!localSettingsAllowed(req, url)) {
      if (req.method === "GET" && url.pathname === "/api/ai/config") sendJson(res, 200, safeAiConfig(req, url));
      else sendJson(res, 403, { error: "此部署的 AI 配置由服务器环境变量管理；网页配置仅开放给本机开发环境。", code: "AI_CONFIG_MANAGED" });
      return;
    }
    if (req.method === "GET") { sendJson(res, 200, { ...editableAiConfig(AI_CONFIG), localSettings: true }); return; }
    const draft = normalizeAiSettings(await readJson(req, 32768), AI_CONFIG);
    if (url.pathname === "/api/ai/config") {
      saveAiSettings(AI_CONFIG_PATH, draft);
      AI_CONFIG = draft;
      aiVersion++;
      for (const job of researchJobs.values()) stopResearch(job, "AI 配置已变更，请重新发起检索");
      sendJson(res, 200, { ...editableAiConfig(AI_CONFIG), localSettings: true }); return;
    }
    if (activeAiTest) { sendJson(res, 429, { error: "正在测试连接，请稍后再试" }); return; }
    activeAiTest = true;
    try { sendJson(res, 200, await testAiConnection(draft)); }
    finally { activeAiTest = false; }
    return;
  }

  if (["/api/research", "/api/research/cancel", "/api/research/retry"].includes(url.pathname)) { await handleResearch(req, res, url); return; }

  if (url.pathname === "/api/answer") { await handleAnswer(req, res); return; }
  if (url.pathname === "/api/search/more") { await handleMore(res, url); return; }

  if (url.pathname === "/api/circles") {
    const school = getParam(url, "school");
    if (!school) {
      sendJson(res, 400, { error: "请填写学校名" });
      return;
    }
    if (school.length > 80) {
      sendJson(res, 400, { error: "学校名过长" });
      return;
    }
    const circles = await searchCircles(school);
    sendJson(res, 200, { circles, selected: chooseCircle(circles, school) });
    return;
  }

  if (url.pathname === "/api/search") {
    const school = getParam(url, "school");
    const query = getParam(url, "q");
    const circleId = getParam(url, "circleId");
    const page = parsePositiveInt(getParam(url, "page"), 1, MAX_PAGE);
    const searchType = getParam(url, "type") || "8";
    const demo = getParam(url, "demo") === "1";

    if (!query) {
      sendJson(res, 400, { error: "请填写搜索关键词" });
      return;
    }
    if (query.length > 500) {
      sendJson(res, 400, { error: "关键词过长" });
      return;
    }
    if (!SEARCH_TYPES.has(searchType)) {
      sendJson(res, 400, { error: "不支持的搜索分类" });
      return;
    }
    if (school.length > 80 || getParam(url, "circleName").length > 80 || (circleId && !/^\d{1,30}$/.test(circleId) && !(demo && circleId === "demo"))) {
      sendJson(res, 400, { error: "学校名或圈子参数无效" }); return;
    }
    if (demo) {
      const sample = demoSearch(query, page, searchType);
      const { knowledge, ...result } = sample;
      sendJson(res, 200, answerPayload({ ...result, query, page, searchType }, { query, school: sample.circle.name, knowledge, demo: true }));
      return;
    }

    const knowledge = loadKnowledge();
    let resolvedSchool = circleId ? getParam(url, "circleName") || school || "已选圈子" : school;
    const canUseLocal = () => buildEvidence({ query, school: resolvedSchool, items: [], knowledge: knowledge.entries }).sources.length > 0;
    try {
      let circle = null;
      if (circleId) {
        circle = { circleId, name: resolvedSchool, url: `https://hy.sns.sohu.com/circle/${circleId}` };
      } else {
        if (!school) {
          sendJson(res, 400, { error: "请填写学校名" });
          return;
        }
        const circles = await searchCircles(school);
        circle = chooseCircle(circles, school);
        if (!circle) {
          if (!circles.length && canUseLocal()) {
            const empty = { circle: { circleId: "", name: school, url: "" }, query, page: 1, searchType, items: [], pageInfo: { hasMore: false, totalCount: 0, pageIndex: 1 }, tabs: [] };
            sendJson(res, 200, answerPayload(empty, { query, school, knowledge: knowledge.entries, warning: "未找到学校社区圈子，当前展示本地校园资料。" }));
            return;
          }
          sendJson(res, 200, { needSelection: true, circles, query, page, searchType });
          return;
        }
      }
      resolvedSchool = circle.name;
      const keyword = await searchKeywordRound(circle.circleId, query, page, searchType);
      keyword.state.baseWarning = knowledge.warning;
      const items = mergeSearchItems([], keyword.incoming, query, LOAD_LIMIT + KEYWORD_QUERY_LIMIT * 20);
      const result = { circle, query, page, searchType, items, pageInfo: keyword.pageInfo, tabs: keyword.tabs, matching: keywordMatching(keyword.state, items) };
      const warning = [knowledge.warning, keyword.warning].filter(Boolean).join(" ");
      sendJson(res, 200, answerPayload(result, { query, school: circle.name, knowledge: knowledge.entries, warning, keywordState: keyword.state }));
    } catch (error) {
      if (!canUseLocal()) throw error;
      const empty = { circle: { circleId: "", name: resolvedSchool, url: "" }, query, page: 1, searchType, items: [], pageInfo: { hasMore: false, totalCount: 0, pageIndex: 1 }, tabs: [] };
      sendJson(res, 200, answerPayload(empty, { query, school: resolvedSchool, knowledge: knowledge.entries, warning: "社区搜索暂不可用，当前仅根据本地校园资料回答。" }));
    }
    return;
  }

  sendJson(res, 404, { error: "接口不存在" });
}

const server = http.createServer(async (req, res) => {
  try {
    if (shuttingDown) { sendJson(res, 503, { error: "服务正在更新，请稍后重试" }); return; }
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' https: data:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    // Only an explicitly trusted deployment proxy may supply the scheme. Host
    // remains the actual Host header, never an arbitrary forwarded host.
    const scheme = TRUST_PROXY && req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    const url = new URL(req.url || "/", `${scheme}://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      const allowedMethods = url.pathname === "/api/ai/config" || url.pathname === "/api/research" ? ["GET", "POST"] : [url.pathname === "/api/answer" || url.pathname === "/api/ai/test" || url.pathname === "/api/research/cancel" || url.pathname === "/api/research/retry" ? "POST" : "GET"];
      if (!allowedMethods.includes(req.method)) {
        res.setHeader("Allow", allowedMethods.join(", "));
        sendJson(res, 405, { error: `此接口只支持 ${allowedMethods.join("、")}` });
        return;
      }
      if (req.headers["sec-fetch-site"] === "cross-site" || (req.headers.origin && req.headers.origin !== url.origin)) { sendJson(res, 403, { error: "仅允许当前站点页面发起请求" }); return; }
      await handleApi(req, res, url);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405);
      res.end("Method not allowed");
      return;
    }
    serveStatic(res, url.pathname);
  } catch (error) {
    console.error("请求失败：", error?.name || "Error");
    const message = error?.name === "TimeoutError" ? "上游请求超时，请稍后重试" : error?.message || "服务器错误";
    if (!res.headersSent) sendJson(res, error?.status || 502, { error: message, ...(error.code && typeof error.code === "string" ? { code: error.code } : {}) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`校园万事通已启动：http://${HOST}:${PORT} · ${AI_CONFIG.label}`);
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(memorySweep);
  server.close();
  const deadline = setTimeout(() => process.exit(1), 5000);
  deadline.unref();
  for (const job of researchJobs.values()) stopResearch(job);
  process.exit(0);
}
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
