import { annotateSourceConfidence, sourceClaimDetails, sourceScopeNames } from "./source-confidence.mjs";
import { fuzzyMatchScore, courseQueryFocus, courseScopeMatch, matchesQueryScope, queryScopeAnchors } from "./query.mjs";
import { normalizeFeedMedia } from "./feed-media.mjs";

const DAY = 86_400_000;
const EARLIEST_TIMESTAMP = Date.UTC(2000, 0, 1);
const MAX_SOURCES = 40;
const SOURCE_LIMIT_CAP = 120;
const RECENT_DAYS = 90;
const STALE_DAYS = 180;

// These groups are search aliases, not claims about a school or its services.
const TOPICS = [
  ["校园卡", "一卡通", "学生卡", "饭卡"],
  ["校园网", "校园网络", "上网", "宽带"],
  ["图书馆", "借书", "还书", "借阅"],
  ["食堂", "饭堂", "餐厅"],
  ["快递", "驿站", "取件", "收件"],
  ["宿舍", "寝室", "住宿"],
  ["校车", "班车"],
  ["打印", "复印"],
  ["选课", "退课"],
  ["医保", "医疗保险"],
  ["校医院", "医务室"],
  ["奖学金", "助学金"],
  ["自习室", "自习"],
];

const QUESTION_WORDS = /有人知道|谁知道|求问|求助|求解|求告知|求个|求一个|请问|想问|想知道|有没有|有无|能不能|可不可以|是不是|行不行|要不要|需不需要|会不会|开不开|怎么|如何|哪里|在哪|几点|几楼|何时|什么时候|是否|能否/u;
const QUERY_FILLERS = /请问|有人知道|谁知道|想知道|帮忙|求助|求问|求告知|可不可以|能不能|有没有|怎么样|什么时候|怎么|如何|是否|能否|在哪儿|在哪里|在哪|哪里|什么|几点|多少|有关|关于|一下|谢谢|请教|请|吗|呢|呀|啊|的|了/gu;
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

function cleanText(value, limit = 1600) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value)
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:nbsp|amp|lt|gt|quot|apos|#39);/gi, (entity) => ({
      "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">",
      "&quot;": '"', "&apos;": "'", "&#39;": "'",
    })[entity.toLowerCase()])
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, limit);
}

function normalize(value) {
  return cleanText(value, 6000).normalize("NFKC").toLocaleLowerCase("zh-CN");
}

function compact(value) {
  return normalize(value).replace(/[^\p{L}\p{N}]+/gu, "");
}

function schoolKey(value) {
  // Deliberately no fuzzy school matching: similarly named campuses may differ.
  return normalize(value).replace(/\s+/g, "");
}

function safeUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return "";
  const trimmed = value.trim();
  if (!trimmed || /[\u0000-\u0020\u007f\\]/u.test(trimmed)) return "";
  try {
    const parsed = new URL(trimmed);
    if (!["https:", "http:"].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return "";
    return parsed.href;
  } catch {
    return "";
  }
}

function epoch(value, now) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "number" && !(typeof value === "string" && /^\d{10,13}(?:\.\d+)?$/.test(value.trim()))) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const timestamp = number < 100_000_000_000 ? number * 1000 : number;
  return timestamp >= EARLIEST_TIMESTAMP && timestamp <= now + DAY ? Math.trunc(timestamp) : null;
}

function parseTimestamp(value, now) {
  const numeric = epoch(value, now);
  if (numeric !== null) return numeric;
  if (typeof value !== "string") return null;
  const text = value.trim();
  // Reject permissive Date.parse inputs such as popularity score "88" or "1970".
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  if (!match) return null;
  const [, y, m, d, h = "0", minute = "0", second = "0", zone] = match;
  const year = Number(y), month = Number(m), date = Number(d);
  const hour = Number(h), minutes = Number(minute), seconds = Number(second);
  const calendar = new Date(Date.UTC(year, month - 1, date));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== date || hour > 23 || minutes > 59 || seconds > 59) return null;
  // Source dates without a zone are campus-local dates (Asia/Shanghai).
  const iso = `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}T${h.padStart(2, "0")}:${minute.padStart(2, "0")}:${second.padStart(2, "0")}${zone || "+08:00"}`;
  const timestamp = Date.parse(iso);
  return Number.isFinite(timestamp) && timestamp >= EARLIEST_TIMESTAMP && timestamp <= now + DAY ? timestamp : null;
}

function dateLabel(timestamp) {
  if (timestamp === null) return "";
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(timestamp);
}

function queryFeatures(query, school) {
  let text = normalize(query);
  const schoolText = normalize(school);
  if (schoolText) text = text.split(schoolText).join(" ");
  const topics = TOPICS.filter((aliases) => aliases.some((alias) => compact(text).includes(alias)));
  const meaningful = text.replace(QUERY_FILLERS, " ");
  const tokens = new Map();
  for (const part of segmenter.segment(meaningful)) {
    const token = compact(part.segment);
    if (token.length >= 2 && !["校园", "学校", "校内", "可以", "知道", "时间", "地方"].includes(token)) tokens.set(token, 1);
  }
  for (const run of meaningful.match(/[\p{Script=Han}]{2,}/gu) || []) {
    for (let i = 0; i < run.length - 1; i++) {
      const token = run.slice(i, i + 2);
      if (!["校园", "学校", "校内"].includes(token) && !tokens.has(token)) tokens.set(token, 0.55);
    }
  }
  if (!tokens.size && !topics.length && compact(meaningful).length === 1) tokens.set(compact(meaningful), 1);
  const intents = [];
  if (/(?:几点|何时|什么时候|(?:开放|开馆|闭馆|开门|关门|营业|办理|服务|考试|放假|开学|熄灯|断网|停水|停电|报名|截止|选课|上课|下课)时间|(?:开放|营业|开馆)到)/u.test(text)) intents.push("time");
  if (/(?:哪里|在哪|地址|地点|位置|几楼)/u.test(text)) intents.push("location");
  if (/(?:多少钱|费用|收费|价格|花费|要钱|免费吗)/u.test(text)) intents.push("cost");
  return { topics, tokens, phrase: compact(meaningful), intents, hours: /开放|开馆|闭馆|开门|关门|营业/u.test(text) };
}

const CLOCK_TIME = String.raw`(?<!\d)(?:[01]?\d|2[0-3]|[零一二三四五六七八九十两]{1,3})\s*(?:[:：]\s*[0-5]\d|点(?:半|整)?|时)`;
const SCHEDULE_TIME = String.raw`(?:${CLOCK_TIME}|24\s*小时|全天|通宵|上午|早上|中午|下午|晚上|晚间|凌晨|半夜|工作日|周[一二三四五六日天末]|星期[一二三四五六日天]|每天|每日|寒假|暑假|节假日|\d{1,2}\s*月\s*\d{1,2}\s*[日号])`;

function matchesTimeIntent(features, answer) {
  // A time mentioned in a trip, lost-property story, or closing-song review is
  // not an opening schedule. Require an actual schedule relationship instead.
  const schedule = questionText(answer).replace(/(?:闭馆|开馆|关门|开门)[^，,。;；！？!?\n]{0,8}(?:音乐|铃声|歌曲|歌|铃|广播|提示音)/gu, "相关声音");
  const guidance = /(?:开放|开闭馆|开馆|闭馆|营业|服务)(?:时间|时段|安排)/u.test(schedule)
    && /(?:查看|参照|查阅|看|留意|关注|参考|以)[^。！？!?\n]{0,24}(?:公告|通知|官网|网站|页面|公示)|(?:公告|通知)[^。！？!?\n]{0,15}(?:为准|确认|公布|更新)/u.test(schedule);
  if (guidance) return true;

  // Short replies such as "22点" or "图书馆 08:00—22:00" are useful when the
  // question/context identifies the subject; extra personal narrative is not.
  let bare = schedule.trim();
  for (const aliases of features.topics) for (const alias of aliases) bare = bare.split(alias).join("").trim();
  bare = bare.replace(/^(?:工作日|周末|每天|每日|星期[一二三四五六日天])\s*/u, "")
    .replace(/^(?:(?:开放|营业|开馆|闭馆|开门|关门)?时间)?\s*(?:为|是)?\s*[:：]?\s*/u, "");
  if (new RegExp(`^${CLOCK_TIME}(?:\\s*[-—–~～至到]\\s*${CLOCK_TIME})?\\s*[。！!，,]*$`, "u").test(bare)) return true;

  const events = features.hours
    ? String.raw`(?:(?:开门|关门|开馆|闭馆)(?!前|后|时(?!间))|开放(?!麦|讲座|课程|平台|世界|日|题|讨论|式)|营业|清场|休馆|停业|不打烊)`
    : String.raw`(?:开门|关门|开馆|闭馆|开放|营业|清场|休馆|熄灯|断网|停水|停电|放假|开学|报名|截止|选课|上课|下课|办理|考试|开始服务|停止服务|暂停服务)`;
  const between = String.raw`[^，,。;；！？!?\n]{0,12}`;
  if (new RegExp(`${SCHEDULE_TIME}${between}${events}|${events}${between}${SCHEDULE_TIME}`, "u").test(schedule)) return true;
  // Explicit day-long closure notices are useful even without clock hours.
  return /(?:今天|今日|明天|明日|本周|这周)[^，,。;；！？!?\n]{0,10}(?:不开放|不营业|不开门|休馆|全天闭馆|闭馆一天|暂停开放)/u.test(schedule);
}

function matchesIntent(features, answer) {
  const patterns = {
    location: /\d+[楼层栋号]|[一二三四五六七八九十]+[楼层栋号]|[东西南北中](?:侧|面|门|区)|位于|在.{0,18}(?:楼|门|区|中心|室|处|馆|场)|地址|地点|位置|服务中心|信息中心|线上|线下|网站|官网|公众号|小程序|app/iu,
    cost: /免费|不收费|收费|费用|价格|\d+(?:\.\d+)?\s*元|[零一二三四五六七八九十百两]+元|￥|人民币|补贴/u,
  };
  return features.intents.every((intent) => intent === "time" ? matchesTimeIntent(features, answer) : patterns[intent].test(answer));
}

function relevanceOf(features, value) {
  const text = compact(value);
  if (!text || (!features.tokens.size && !features.topics.length)) return 0;
  const topicMatches = features.topics.filter((aliases) => aliases.some((alias) => text.includes(alias))).length;
  if (features.topics.length && !topicMatches) return 0;
  let total = 0, matched = 0;
  for (const [token, weight] of features.tokens) {
    total += weight;
    if (text.includes(token)) matched += weight;
  }
  const coverage = total ? matched / total : 0;
  const exact = features.phrase.length >= 2 && text.includes(features.phrase);
  const topicScore = features.topics.length ? topicMatches / features.topics.length : 0;
  const score = exact ? 1 : features.topics.length ? 0.5 * topicScore + 0.5 * coverage : coverage;
  return Math.round(Math.min(1, score) * 1000) / 1000;
}

function questionText(value) {
  // Fox-friend emoticons and Unicode emoji can follow an otherwise unmarked
  // question. Ignore these decorations only for classification, not quotation.
  return value.normalize("NFKC").replace(/\[[^\]\r\n]{1,24}\]/gu, "")
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\u200d\ufe0e\ufe0f]/gu, "")
    .trim();
}

function isQuestion(value) {
  const text = questionText(value);
  return /[?？]/u.test(text) || QUESTION_WORDS.test(text)
    || /^(?:求|蹲|同问|想了解|咨询)/u.test(text)
    || /(?:吗|么|呢|了没|门没)$/u.test(text.replace(/[\p{P}\p{S}\s]+$/u, ""));
}

function declarativeText(value) {
  const parts = cleanText(value).split(/(?<=[。！？!?；;])|\n+/u);
  const retained = [];
  for (let part of parts) {
    part = part.trim();
    const classified = questionText(part);
    if (!classified || /^(?:谢谢|感谢|同问|蹲|顶|不知道|不清楚|求|帮顶|路过)[。！!\s]*$/u.test(classified)) continue;
    const topicOnly = /(?:开放时间|营业时间|闭馆时间|开馆时间|关门时间|办理时间|办理流程|补办流程|预约方法|补办方法|办理方法|办理地点|补办地点|营业地点)[。！!]?$/u.test(classified) && !/[:：\d零一二三四五六七八九十]/u.test(classified);
    if (topicOnly || isQuestion(part)) {
      // Explicit "question: answer" text can retain only its answer section.
      const colon = part.search(/[:：]/u);
      if (colon >= 0) {
        const answer = part.slice(colon + 1).trim();
        if (answer.length >= 2 && !isQuestion(answer)) retained.push(answer);
      }
      continue;
    }
    retained.push(part);
  }
  return retained.join(" ").trim().slice(0, 1600);
}

function temporalInfo(timestamp, now, origin) {
  const ageDays = timestamp === null ? null : Math.floor((now - timestamp) / DAY);
  const signals = [];
  if (timestamp === null) signals.push("缺少可确认的发布时间或复核时间");
  else if (ageDays < 0) signals.push("来源时间晚于当前时间，需核对");
  else if (ageDays > STALE_DAYS) signals.push(`距今超过 ${STALE_DAYS} 天，内容可能已变化`);
  else if (ageDays <= RECENT_DAYS) signals.push(origin === "knowledge" ? "记录的更新或复核时间在近 90 天内" : "发布时间在近 90 天内");
  else signals.push("来源距今超过 90 天，建议再次核实");
  return { ageDays, stale: ageDays !== null && ageDays > STALE_DAYS, recent: ageDays !== null && ageDays >= 0 && ageDays <= RECENT_DAYS, signals };
}

function communitySource(item, features, now) {
  if (!item || typeof item !== "object") return { reason: "invalid" };
  const raw = cleanText(item.content || item.highlightedText);
  const context = cleanText(item.parentContent, 360);
  const text = declarativeText(raw);
  if (text.length < 2) return { reason: "questionOrEmpty" };
  const relevance = relevanceOf(features, `${raw}\n${context}`);
  if (relevance < 0.28 || !matchesIntent(features, text)) return { reason: "irrelevant" };
  const feedId = cleanText(item.feedId, 96);
  const fallback = /^[\w-]{1,96}$/u.test(feedId) ? `https://hy.sns.sohu.com/?feedDetail=${encodeURIComponent(feedId)}` : "";
  const url = safeUrl(item.url || fallback);
  if (!url) return { reason: "unsafeOrMissingUrl" };
  const timestamp = parseTimestamp(item.timestamp, now) ?? parseTimestamp(item.time, now) ?? epoch(item.score, now);
  const temporal = temporalInfo(timestamp, now, "community");
  const signals = ["社区用户提供的线索，未经学校确认", ...temporal.signals];
  if (/(?:听说|据说|我认为|我觉得|应该|好像|可能|大概|似乎|不确定|印象中)/u.test(text)) signals.push("原文含推测或转述，请保留其不确定性");
  return { source: {
    title: item.commentId ? "社区评论" : "社区动态", text, answerText: text, context,
    url, author: cleanText(item.author, 60) || "匿名用户", time: dateLabel(timestamp), timestamp,
    kind: item.commentId ? "评论" : "动态", origin: "community", relevance,
    feedId, commentId: cleanText(item.commentId, 96), ...temporal,
    // A nickname, likes, and comment count never confer authority.
    signals,
  } };
}

function knowledgeSource(entry, features, school, now) {
  if (!entry || typeof entry !== "object" || !schoolKey(school) || schoolKey(entry.school) !== schoolKey(school)) return { reason: "schoolMismatch" };
  const text = declarativeText(entry.answer);
  if (text.length < 2) return { reason: "questionOrEmpty" };
  const title = cleanText(entry.question, 120) || "人工维护资料";
  const keywords = Array.isArray(entry.keywords) ? entry.keywords.slice(0, 20).map((word) => cleanText(word, 40)).join(" ") : "";
  const relevance = relevanceOf(features, `${title}\n${text}\n${keywords}`);
  if (relevance < 0.28 || !matchesIntent(features, text)) return { reason: "irrelevant" };
  const url = safeUrl(entry.url);
  if (!url) return { reason: "unsafeOrMissingUrl" };
  const updatedTimestamp = parseTimestamp(entry.updatedAt, now);
  const reviewedTimestamp = parseTimestamp(entry.reviewedAt, now);
  const dates = [updatedTimestamp, reviewedTimestamp].filter((value) => value !== null);
  const timestamp = dates.length ? Math.max(...dates) : null;
  const temporal = temporalInfo(timestamp, now, "knowledge");
  return { source: {
    title, text, answerText: text, url, author: "人工维护资料", time: dateLabel(timestamp), timestamp,
    kind: cleanText(entry.category, 40) || "校内资料", origin: "knowledge", relevance,
    knowledgeId: cleanText(entry.id, 80), updatedAt: dateLabel(updatedTimestamp), reviewedAt: dateLabel(reviewedTimestamp),
    ...temporal, signals: ["学校名称精确匹配的人工维护资料；链接内容仍需自行核实", ...temporal.signals],
  } };
}

/** Build bounded, attributed evidence. Relevance is lexical match, not a confidence probability. */
export function buildEvidence({ query = "", school = "", items = [], knowledge = [], maxSources = MAX_SOURCES, now = Date.now() } = {}) {
  now = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  query = cleanText(query, 160);
  school = cleanText(school, 100);
  const requestedLimit = Number(maxSources);
  const sourceLimit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(SOURCE_LIMIT_CAP, Math.floor(requestedLimit))) : MAX_SOURCES;
  const consideredItems = (Array.isArray(items) ? items : []).slice(0, 200);
  const features = queryFeatures(query, school);
  const excluded = { irrelevant: 0, questionOrEmpty: 0, unsafeOrMissingUrl: 0, schoolMismatch: 0, duplicate: 0, invalid: 0 };
  const candidates = [];
  // Bounds also keep imported, untrusted data from dominating a local request.
  const results = [
    ...(Array.isArray(knowledge) ? knowledge : []).slice(0, 1000).map((entry) => knowledgeSource(entry, features, school, now)),
    ...consideredItems.map((item) => communitySource(item, features, now)),
  ];
  for (const result of results) {
    if (result.source) candidates.push(result.source);
    else if (Object.hasOwn(excluded, result.reason)) excluded[result.reason]++;
  }
  const rank = (source) => source.relevance + (source.origin === "knowledge" ? 0.35 : 0) + (source.recent ? 0.06 : source.stale ? -0.08 : 0);
  candidates.sort((a, b) => rank(b) - rank(a) || (b.timestamp || 0) - (a.timestamp || 0) || a.url.localeCompare(b.url));
  const seenText = new Set(), seenThreads = new Set(), seenKnowledge = new Set();
  const sources = [];
  let eligibleCount = 0;
  for (const candidate of candidates) {
    const fingerprint = compact(candidate.text);
    const thread = candidate.origin === "community" ? candidate.feedId || candidate.url : "";
    const knowledgeKey = candidate.origin === "knowledge" ? candidate.knowledgeId || `${candidate.url}|${candidate.title}` : "";
    if (seenText.has(fingerprint) || (thread && seenThreads.has(thread)) || (knowledgeKey && seenKnowledge.has(knowledgeKey))) {
      excluded.duplicate++;
      continue;
    }
    seenText.add(fingerprint);
    if (thread) seenThreads.add(thread);
    if (knowledgeKey) seenKnowledge.add(knowledgeKey);
    eligibleCount++;
    if (sources.length < sourceLimit) sources.push({ id: `S${sources.length + 1}`, ...candidate });
  }
  // Preserve legacy keyword selection/order while exposing comparable scores.
  const scored = annotateSourceConfidence(sources.map(source => ({
    ...source, answerRelevance: researchAnswerRelevance({ query, school, text: source.text, context: source.context || source.title }),
  })), { query, school, now });
  sources.forEach((source, index) => { source.confidence = scored[index].confidence; });
  const communityCount = sources.filter((source) => source.origin === "community").length;
  const knowledgeCount = sources.filter((source) => source.origin === "knowledge").length;
  const recentCount = sources.filter((source) => source.recent).length;
  const reasons = [];
  let level = "insufficient", label = "证据不足";
  if (sources.length) {
    level = "caution"; label = "有线索，待核实";
    if (sources.some((source) => source.origin === "knowledge" && source.recent)) {
      level = "supported"; label = "有可追溯资料";
      reasons.push("找到学校名称精确匹配、记录时间较近且有来源链接的人工维护资料");
    } else if (communityCount) {
      reasons.push(communityCount === 1 ? "只有 1 条独立社区线索，不能据此认定为学校规定" : `找到 ${communityCount} 条独立社区线索；数量不代表内容已被证实`);
    } else reasons.push("找到相关人工维护资料，但需要核实其时效");
    if (sources.some((source) => source.stale)) reasons.push("部分来源距今超过 180 天，规则和时间可能已变化");
    if (sources.some((source) => source.timestamp === null)) reasons.push("部分来源缺少可确认时间，无法判断是否仍适用");
    if (sources.some((source) => source.signals.some((signal) => signal.includes("推测")))) reasons.push("部分原文包含推测或转述，不能按确定事实引用");
  } else {
    reasons.push("未找到与问题相关、可追溯且包含陈述性内容的来源");
    if (excluded.questionOrEmpty) reasons.push("求助帖、问句和空内容没有作为答案证据");
  }
  return {
    query, school, sources, excluded,
    coverage: { consideredItems: consideredItems.length, eligibleCount, shownCount: sources.length, sourceLimit, limited: eligibleCount > sources.length },
    assessment: { level, label, reasons, communityCount, knowledgeCount, recentCount },
    policy: { relevanceMeaning: "文本相关度，不是可信概率", confidenceMeaning: "证据评分用于比较来源，不是事实正确概率", recentDays: RECENT_DAYS, staleDays: STALE_DAYS },
  };
}

const RESEARCH_UNCERTAINTY = /(?:听说|听.{0,6}说|据说|传闻|我认为|我觉得|应该|好像|可能|大概|似乎|不确定|印象中|未证实|待核实|谣言|我忘了|记不清|没上过)/u;

function researchQuestion(value) {
  const text = questionText(value);
  if (isQuestion(text)) return true;
  // Natural course-selection questions often omit their question mark. These
  // remain questions even when a search alias happens to match them exactly.
  if (/(?:不管|无论|不论|随便).*(?:哪个|哪位|谁)|(?:哪个|哪位).*(?:都|均|一样)/u.test(text)) return false;
  if (/(?:不管|无论|不论|随便).{0,16}(?:多少|几个|几分)/u.test(text)) return false;
  if (/^(?:想)?问问|是什么|是啥|考什么|考啥|怎么考|难不难|(?:多少|几个|几分).{0,18}(?:及格|合格|满分)|(?:多少|几个|几分).{0,18}[呀啊呢吗]$/u.test(text.replace(/[\p{P}\p{S}\s]+$/u, ""))) return true;
  return /哪(?:一)?[个位门]|(?:选|挑|报|推荐)(?:择)?谁|谁.{0,24}(?:给分|评分|好过|讲得|讲课|授课|推荐|容易|严格|宽松)|(?:老师|课程).{0,12}(?:选谁|推荐谁)/u.test(text);
}

function researchStatement(value) {
  const retained = [];
  for (const part of declarativeText(value).split(/(?<=[。！？!?；;])|\n+/u)) {
    const text = part.trim();
    if (!text) continue;
    if (!researchQuestion(text)) retained.push(text);
    else {
      const colon = text.search(/[:：]/u);
      const answer = colon >= 0 ? text.slice(colon + 1).trim() : "";
      if (answer.length >= 2 && !researchQuestion(answer)) retained.push(answer);
    }
  }
  return retained.join(" ").slice(0, 1600);
}

function researchMatchers(query, relatedQueries, school) {
  const seen = new Set(), matchers = [];
  for (const value of [query, ...(Array.isArray(relatedQueries) ? relatedQueries.slice(0, 12) : [])]) {
    const text = cleanText(value, 160), key = compact(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    matchers.push({ query: text, features: queryFeatures(text, school) });
  }
  return matchers;
}

function researchMatch(matchers, value) {
  const matches = matchers.map(({ query, features }) => ({ query, relevance: relevanceOf(features, value) }))
    .filter(({ relevance }) => relevance >= 0.28);
  return { relevance: Math.max(0, ...matches.map(({ relevance }) => relevance)), matchedQueries: matches.map(({ query }) => query) };
}

const RESEARCH_CLOSE_EVENT = /关门|闭馆|下班|打烊|停业|停止(?:营业|服务|取件)|暂停(?:营业|服务|取件)/u;
const RESEARCH_OPEN_EVENT = /开门|开馆|上班|开始(?:营业|服务|取件)/u;
const RESEARCH_TIME_QUESTION = /几点|几时|何时|什么时候|营业时间|开放时间|开闭馆时间|关门时间|开门时间|闭馆时间|开馆时间|下班时间|上班时间|服务时间/u;
const RESEARCH_BARE_TIME = new RegExp(`^(?:(?:大约|大概|应该|好像|听说|一般|通常|差不多|可能)(?:是)?|是)?\\s*(?:早上|上午|中午|下午|晚上|晚间|凌晨)?\\s*${CLOCK_TIME}(?:\\s*[-—–~～至到]\\s*(?:早上|上午|中午|下午|晚上|晚间|凌晨)?\\s*${CLOCK_TIME})?\\s*(?:左右|吧|了|的|哦|噢|哈|[。！!，,\\s])*$`, "u");

function researchScopeNames(value, school) {
  let text = normalize(value).replace(QUERY_FILLERS, "").replace(/的/gu, "");
  if (school) text = text.split(normalize(school)).join("");
  const names = new Set();
  for (const match of text.matchAll(/([\p{Script=Han}\p{L}\p{N}]{2,16}?)(?:校区|(?:菜鸟|京东|顺丰|中通|圆通|韵达|申通|极兔)?(?:快递站|驿站|快递点|取件点))/gu)) {
    const name = match[1].split(/(?:今天|明天|昨天|现在|请|问|在|到|去|说)/u).at(-1);
    if (name && !/^(?:学校|校园|本校|校内|校外|我们|这个|那个|这边|那边|附近)$/u.test(name)) names.add(name);
  }
  return names;
}

function courseAnswerBearing(query, answer, parent) {
  const assessment = /期末|考试|考核|考什么|考啥|怎么考/u.test(query);
  const difficulty = /难不难|难吗|难么|难度|好过|轻松|好拿|简单/u.test(query)
    || query.length <= 25 && /怎么样|如何/u.test(query);
  const equipment = /器械|器材|什么样|在哪|在哪个|在那个/u.test(query);
  const threshold = /多少|几个|几分|及格|评分|满分/u.test(query);
  const lesson = /上课|训练|练什么|学什么|上什么/u.test(query);
  const actions = /正反手|正手|反手|搓球|对打|跳绳|仰卧起坐|卧推|平板支撑|高抬腿/u;
  if (assessment && (/考试|考核|期末|考的|考了|考是|成绩|满分|及格/u.test(answer)
    || actions.test(answer) && (/\d|[一二三四五六七八九十两]|考/u.test(answer) || /期末|考试|考核|考什么|怎么考/u.test(parent)))) return true;
  if (difficulty && /不难|不算难|很难|难度|简单|轻松|好过|好拿|累|费劲|容易|零基础|加练|满分|带飞|偷懒/u.test(answer)) return true;
  if (equipment && /器材|器械|杠铃片|健身房|瑜伽垫|斜板|仰卧板|辅助器|凳|垫子|负重/u.test(answer)) return true;
  if (threshold && (/及格|满分|评分|标准/u.test(answer)
    || /(?:\d+(?:\.\d+)?|[一二三四五六七八九十百两]+)\s*(?:个|次|分|秒|米)/u.test(answer)
      && (/考|成绩/u.test(answer) || answer.length <= 16 && /多少|几个|几分|及格|标准/u.test(parent)))) return true;
  if (lesson && /上课|平时|训练|练|教|跑步/u.test(answer)) return true;
  return false;
}

/** A complete yes/no reply is usable only under its own named teacher's exact policy question. */
export function researchShortPolicyAnswer({ query = "", text = "", context = "" } = {}) {
  const requested = queryScopeAnchors(query).filter(anchor => anchor.kind === "person");
  const parents = queryScopeAnchors(context).filter(anchor => anchor.kind === "person");
  if (requested.length !== 1 || parents.length !== 1 || requested[0].name !== parents[0].name) return false;
  if (!/查重|重复率/u.test(query) || !/查重|重复率/u.test(context) || !researchQuestion(context)) return false;
  return /^(?:会|不会|不查|要查|会查|查|不查重|会查重|要查重)[的呀吧啊。！!\s]*$/u.test(questionText(text));
}

/** Rank answer-bearing statements without treating a parent question as a claim. */
export function researchAnswerRelevance({ query = "", school = "", text = "", context = "" } = {}) {
  const features = queryFeatures(cleanText(query, 500), school);
  if (RESEARCH_TIME_QUESTION.test(query) && !features.intents.includes("time")) features.intents.push("time");
  const answer = researchStatement(text);
  if (!answer || researchQuestion(answer)) return "context";
  const parent = cleanText(context, 1600);
  if (!matchesQueryScope(query, { text: answer, context: parent })) return "context";
  const courseFocus = courseQueryFocus(query);
  const courseScope = courseFocus.length ? courseScopeMatch(query, { text: answer, context: parent }) : "none";
  if (courseFocus.length && ["none", "mismatch"].includes(courseScope)) return "context";
  const ownLexical = relevanceOf(features, answer), parentLexical = relevanceOf(features, parent);
  const ownRelevance = ownLexical >= 0.28 || features.topics.length ? ownLexical : fuzzyMatchScore(query, { text: answer });
  const parentRelevance = parentLexical >= 0.28 || features.topics.length ? parentLexical : fuzzyMatchScore(query, { text: parent });
  if (Math.max(ownRelevance, parentRelevance) < 0.28) return "context";
  const requestedScopes = researchScopeNames(query, school);
  const ownScopes = researchScopeNames(answer, school), parentScopes = researchScopeNames(parent, school);
  const sourceScopes = ownScopes.size ? ownScopes : parentScopes;
  if (requestedScopes.size && sourceScopes.size && ![...sourceScopes].some(name => requestedScopes.has(name))) return "context";
  if (requestedScopes.size && !sourceScopes.size) return "supporting";
  if (researchShortPolicyAnswer({ query, text: answer, context: parent })) return "direct";
  if (queryScopeAnchors(query).some(anchor => anchor.kind === "person") && /查重|重复率/u.test(query)
    && /查重|重复率|重复检测/u.test(answer)) return "direct";
  // A multi-part assessment question can be answered one dimension at a time.
  // Short replies may use only their own unambiguous course parent, while an
  // explicitly different course/level can never become a direct answer.
  if (courseFocus.length && courseAnswerBearing(query, answer, parent)) {
    const female = /女生|女孩子|女孩/u.test(query), male = /男生|男孩子|男孩/u.test(query);
    if (female && !male && /男生|男孩子|男孩/u.test(answer) && !/女生|女孩子|女孩/u.test(answer)) return "supporting";
    if (male && !female && /女生|女孩子|女孩/u.test(answer) && !/男生|男孩子|男孩/u.test(answer)) return "supporting";
    return courseScope === "exact" ? "direct" : "supporting";
  }
  if (!features.intents.length) {
    const teacherChoice = /老师|教师/u.test(query) && /选|哪个|哪位|谁|评价|怎么样/u.test(query);
    if (teacherChoice) return /老师|教授|讲师/u.test(answer) && /讲|授课|作业|考核|给分|评分|平时|点名|小测|论文|考试|严格|宽松|推荐/u.test(answer) ? "direct" : "supporting";
    return !researchQuestion(query) && ownRelevance >= 0.28 ? "direct" : "supporting";
  }
  if (features.intents.includes("time")) {
    const closing = RESEARCH_CLOSE_EVENT.test(query), opening = RESEARCH_OPEN_EVENT.test(query);
    const parentClosing = RESEARCH_CLOSE_EVENT.test(parent), parentOpening = RESEARCH_OPEN_EVENT.test(parent);
    const bareTime = RESEARCH_BARE_TIME.test(questionText(answer));
    if (bareTime) {
      // A reply such as "8点" needs its own explicit, unambiguous time question.
      // A closing-time query cannot borrow a reply to an opening-time question.
      const sameEvent = closing && !opening ? parentClosing && !parentOpening
        : opening && !closing ? parentOpening && !parentClosing : true;
      const parallelScopes = /(?:和|与|及|、|或|\/)[^，,。！？?\n]{0,12}(?:校区|快递站|驿站|快递点|取件点)/u.test(parent);
      const oneTopic = queryFeatures(parent, school).topics.length <= 1;
      return parentRelevance >= 0.28 && parentScopes.size <= 1 && !parallelScopes && oneTopic && RESEARCH_TIME_QUESTION.test(parent) && sameEvent ? "direct" : "supporting";
    }
    const oppositeOnly = closing && !opening ? RESEARCH_OPEN_EVENT.test(answer) && !RESEARCH_CLOSE_EVENT.test(answer)
      : opening && !closing ? RESEARCH_CLOSE_EVENT.test(answer) && !RESEARCH_OPEN_EVENT.test(answer) : false;
    const timeValue = new RegExp(SCHEDULE_TIME, "u").test(answer);
    const explicitSchedule = matchesTimeIntent(features, answer)
      || new RegExp(`${CLOCK_TIME}[^，,。;；！？!?\\n]{0,8}(?:下班|打烊|停止取件)|(?:下班|打烊|停止取件)[^，,。;；！？!?\\n]{0,8}${CLOCK_TIME}`, "u").test(answer);
    return timeValue && explicitSchedule && !oppositeOnly ? "direct" : "supporting";
  }
  return matchesIntent(features, answer) ? "direct" : "supporting";
}

function researchQueryList(value) {
  return [...new Set((Array.isArray(value) ? value : []).slice(0, 12).map(query => cleanText(query, 40)).filter(query => query.length >= 2))];
}

function answerPriority(answerRelevance) {
  return answerRelevance === "direct" ? 3 : answerRelevance === "supporting" ? 1 : 0;
}

function researchMedia(item) {
  const raw = normalizeFeedMedia(item), urls = new Set(), images = [];
  for (const image of [...raw.images, ...(Array.isArray(item?.images) ? item.images.slice(0, 20) : [])]) {
    if (image?.kind !== "image") continue;
    const verified = normalizeFeedMedia({ picUrl: image.url, picCount: 1 }).images[0];
    if (verified && !urls.has(verified.url)) { urls.add(verified.url); images.push(verified); }
  }
  const declared = Number(item?.imageCount);
  return { images, imageCount: Math.max(raw.imageCount, images.length, Number.isSafeInteger(declared) && declared >= 0 && declared <= 1000 ? declared : 0), imageTextStatus: "unread" };
}

function researchCommunitySource(item, matchers, school, now, query) {
  if (!item || typeof item !== "object") return { reason: "invalid" };
  // Normalized feed items have no school field: their circle was resolved by
  // the caller. Explicitly attributed imported items must match that school.
  if (!schoolKey(school) || (Object.hasOwn(item, "school") && schoolKey(item.school) !== schoolKey(school))) return { reason: "schoolMismatch" };
  const raw = cleanText(item.content || item.highlightedText);
  const media = researchMedia(item);
  const context = cleanText(item.parentContent, 1600) || (media.imageCount && researchQuestion(raw) ? raw : "");
  const text = researchStatement(raw);
  if (text.length < 2 && !media.images.length && !researchShortPolicyAnswer({ query, text, context })) return { reason: "questionOrEmpty" };
  if (!matchesQueryScope(query, { text, context })) return { reason: "irrelevant" };
  if (courseQueryFocus(query).length && ["none", "mismatch"].includes(courseScopeMatch(query, { text, context }))) return { reason: "irrelevant" };
  const matched = researchMatch(matchers, `${raw}\n${context}`);
  if (!matched.matchedQueries.length) return { reason: "irrelevant" };
  const feedId = cleanText(item.feedId, 96);
  const fallback = /^[\w-]{1,96}$/u.test(feedId) ? `https://hy.sns.sohu.com/?feedDetail=${encodeURIComponent(feedId)}` : "";
  const url = safeUrl(item.url || fallback);
  if (!url) return { reason: "unsafeOrMissingUrl" };
  const timestamp = parseTimestamp(item.timestamp, now) ?? parseTimestamp(item.time, now) ?? epoch(item.score, now);
  const temporal = temporalInfo(timestamp, now, "community");
  const uncertainty = RESEARCH_UNCERTAINTY.test(text);
  const retrievedQueries = researchQueryList(item.matchedQueries);
  const answerRelevance = researchAnswerRelevance({ query, school, text, context });
  return { source: {
    title: item.commentId ? "社区评论" : "社区动态", text, answerText: text, context,
    ...media,
    url, author: cleanText(item.author, 60) || "匿名用户", time: dateLabel(timestamp), timestamp,
    kind: item.commentId ? "评论" : "动态", origin: "community", ...matched,
    matchedQueries: retrievedQueries.length ? retrievedQueries : matched.matchedQueries,
    lexicalMatchedQueries: matched.matchedQueries,
    answerRelevance, directAnswer: answerRelevance === "direct", answerScore: answerPriority(answerRelevance),
    feedId, commentId: cleanText(item.commentId, 96), ...temporal,
    uncertainty, claimStatus: "unverified",
    signals: ["社区用户提供的讨论资料，未经学校确认；相关性不代表可据此回答", ...temporal.signals,
      ...(uncertainty ? ["原文含推测或转述，请保留其不确定性，不能据此确认事实"] : [])],
  } };
}

function researchKnowledgeSource(entry, matchers, school, now, query) {
  if (!entry || typeof entry !== "object" || !schoolKey(school) || schoolKey(entry.school) !== schoolKey(school)) return { reason: "schoolMismatch" };
  const text = researchStatement(entry.answer);
  if (text.length < 2) return { reason: "questionOrEmpty" };
  const title = cleanText(entry.question, 120) || "人工维护资料";
  if (!matchesQueryScope(query, { text, context: title })) return { reason: "irrelevant" };
  const keywords = Array.isArray(entry.keywords) ? entry.keywords.slice(0, 20).map((word) => cleanText(word, 40)).join(" ") : "";
  const matched = researchMatch(matchers, `${title}\n${text}\n${keywords}`);
  if (!matched.matchedQueries.length) return { reason: "irrelevant" };
  const url = safeUrl(entry.url);
  if (!url) return { reason: "unsafeOrMissingUrl" };
  const updatedTimestamp = parseTimestamp(entry.updatedAt, now), reviewedTimestamp = parseTimestamp(entry.reviewedAt, now);
  const dates = [updatedTimestamp, reviewedTimestamp].filter((value) => value !== null);
  const timestamp = dates.length ? Math.max(...dates) : null;
  const temporal = temporalInfo(timestamp, now, "knowledge");
  const uncertainty = RESEARCH_UNCERTAINTY.test(text);
  const answerRelevance = researchAnswerRelevance({ query, school, text, context: title });
  return { source: {
    title, text, answerText: text, url, author: "人工维护资料", time: dateLabel(timestamp), timestamp,
    kind: cleanText(entry.category, 40) || "校内资料", origin: "knowledge", ...matched,
    lexicalMatchedQueries: matched.matchedQueries,
    answerRelevance, directAnswer: answerRelevance === "direct", answerScore: answerPriority(answerRelevance),
    knowledgeId: cleanText(entry.id, 80), updatedAt: dateLabel(updatedTimestamp), reviewedAt: dateLabel(reviewedTimestamp),
    ...temporal, uncertainty, claimStatus: "maintained",
    signals: ["学校名称精确匹配的人工维护资料；链接内容仍需自行核实", ...temporal.signals,
      ...(uncertainty ? ["原文含推测或转述，请保留其不确定性，不能据此确认事实"] : [])],
  } };
}

function researchStatementRecord(source) {
  return {
    text: source.text, commentId: source.commentId, author: source.author, context: source.context,
    url: source.url, time: source.time, timestamp: source.timestamp, uncertainty: source.uncertainty,
    matchedQueries: source.matchedQueries,
    lexicalMatchedQueries: source.lexicalMatchedQueries,
    images: source.images || [], imageCount: source.imageCount || 0, imageTextStatus: "unread",
    ...(source.retrievalPriority ? { retrievalPriority: source.retrievalPriority } : {}),
    answerRelevance: source.answerRelevance, directAnswer: source.directAnswer, answerScore: source.answerScore,
  };
}

function aggregateResearchThread(target, incoming, now) {
  target.statements.push(researchStatementRecord(incoming));
  // Only provided, statement-bearing text is quotable. Parent questions stay
  // in context, and the individual comments retain their real attribution.
  target.text = target.statements.map(({ text }) => text).join("\n");
  target.answerText = target.text;
  target.images = [...new Map(target.statements.flatMap(statement => statement.images || []).map(image => [image.url, image])).values()];
  target.imageCount = target.statements.reduce((sum, statement) => sum + (statement.imageCount || 0), 0);
  target.imageTextStatus = "unread";
  target.context = [...new Set(target.statements.map(({ context }) => context).filter(Boolean))].join("\n");
  target.matchedQueries = [...new Set([...target.matchedQueries, ...incoming.matchedQueries])];
  target.lexicalMatchedQueries = [...new Set([...target.lexicalMatchedQueries, ...incoming.lexicalMatchedQueries])];
  if (incoming.retrievalPriority && (!target.retrievalPriority || incoming.retrievalPriority.scopeRank < target.retrievalPriority.scopeRank)) target.retrievalPriority = incoming.retrievalPriority;
  if (incoming.answerScore > target.answerScore) {
    target.answerRelevance = incoming.answerRelevance;
    target.answerScore = incoming.answerScore;
    target.directAnswer = incoming.directAnswer;
  }
  target.relevance = Math.max(target.relevance, incoming.relevance);
  target.uncertainty ||= incoming.uncertainty;
  target.signals = [...new Set([...target.signals, ...incoming.signals, "同一帖子内的多条陈述已合并，只计为 1 条独立社区来源；请逐条核对作者与时间"])];
  const dates = target.statements.map(({ timestamp }) => timestamp).filter((value) => value !== null);
  const allDated = dates.length === target.statements.length;
  const oldest = dates.length ? Math.min(...dates) : null, newest = dates.length ? Math.max(...dates) : null;
  // Conservatively describe recency using the oldest statement; an undated
  // comment cannot inherit another comment's recent publication date.
  target.timestamp = allDated ? oldest : null;
  target.ageDays = allDated ? Math.floor((now - oldest) / DAY) : null;
  target.recent = allDated && dates.every((date) => date <= now && now - date <= RECENT_DAYS * DAY);
  target.stale = dates.some((date) => now - date > STALE_DAYS * DAY);
  target.time = allDated ? (oldest === newest ? dateLabel(oldest) : `${dateLabel(oldest)} — ${dateLabel(newest)}`) : "含未注明时间的陈述";
  target.title = "同帖社区讨论";
  target.kind = "讨论";
}

/**
 * Candidate documents for AI-led, multi-query research, never a conclusion.
 * Alias queries broaden recall; every quoted statement remains attributable.
 * Community input must already belong to the resolved school/circle.
 */
export function buildResearchEvidence({ query = "", school = "", items = [], knowledge = [], relatedQueries = [], retrievalDirections = [], maxSources = SOURCE_LIMIT_CAP, now = Date.now() } = {}) {
  now = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  query = cleanText(query, 160);
  school = cleanText(school, 100);
  const matchers = researchMatchers(query, relatedQueries, school);
  const requestedLimit = Number(maxSources);
  const sourceLimit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(SOURCE_LIMIT_CAP, Math.floor(requestedLimit))) : SOURCE_LIMIT_CAP;
  const consideredItems = (Array.isArray(items) ? items : []).slice(0, 240);
  const consideredKnowledge = (Array.isArray(knowledge) ? knowledge : []).slice(0, 1000);
  const excluded = { irrelevant: 0, questionOrEmpty: 0, unsafeOrMissingUrl: 0, schoolMismatch: 0, duplicate: 0, invalid: 0 };
  const candidates = [];
  const retrieval = new Map((Array.isArray(retrievalDirections) ? retrievalDirections : []).filter(entry => typeof entry?.query === "string").map(entry => [entry.query, entry]));
  for (const result of [
    ...consideredKnowledge.map((entry) => researchKnowledgeSource(entry, matchers, school, now, query)),
    ...consideredItems.map((item) => researchCommunitySource(item, matchers, school, now, query)),
  ]) {
    if (result.source) {
      const directions = result.source.matchedQueries.map(term => retrieval.get(term)).filter(entry => Number.isFinite(entry?.scopeRank));
      if (directions.length) {
        directions.sort((a, b) => a.scopeRank - b.scopeRank || (Number.isFinite(a.totalCount) ? a.totalCount : Infinity) - (Number.isFinite(b.totalCount) ? b.totalCount : Infinity));
        const best = directions[0];
        result.source.retrievalPriority = { scopeRank: best.scopeRank, totalCount: Number.isFinite(best.totalCount) ? best.totalCount : null, query: best.query };
      }
      candidates.push(result.source);
    }
    else if (Object.hasOwn(excluded, result.reason)) excluded[result.reason]++;
  }
  const rank = (source) => answerPriority(source.answerRelevance) + source.relevance + (source.origin === "knowledge" ? 0.35 : 0) + (source.recent ? 0.06 : source.stale ? -0.08 : 0);
  candidates.sort((a, b) => rank(b) - rank(a) || (b.timestamp || 0) - (a.timestamp || 0) || a.url.localeCompare(b.url));
  const seenItems = new Set(), seenKnowledge = new Set(), threads = new Map(), selected = [];
  let aggregatedComments = 0, aggregatedItems = 0;
  for (const candidate of candidates) {
    const thread = candidate.origin === "community" ? candidate.feedId || candidate.url : "";
    const itemKey = thread ? `${thread}|${candidate.commentId ? `comment:${candidate.commentId}` : "post"}` : "";
    const knowledgeKey = candidate.origin === "knowledge" ? candidate.knowledgeId || `${candidate.url}|${candidate.title}` : "";
    if ((itemKey && seenItems.has(itemKey)) || (knowledgeKey && seenKnowledge.has(knowledgeKey))) {
      excluded.duplicate++;
      continue;
    }
    if (itemKey) seenItems.add(itemKey);
    if (knowledgeKey) seenKnowledge.add(knowledgeKey);
    if (thread && threads.has(thread)) {
      aggregateResearchThread(threads.get(thread), candidate, now);
      aggregatedItems++;
      if (candidate.commentId) aggregatedComments++;
    } else {
      if (thread) {
        candidate.statements = [researchStatementRecord(candidate)];
        threads.set(thread, candidate);
      }
      selected.push(candidate);
    }
  }
  // Aggregating an additional comment can improve a thread's match score.
  const scored = annotateSourceConfidence(selected, { query, school, now });
  scored.sort((a, b) => Number(b.directAnswer) - Number(a.directAnswer)
    || (a.retrievalPriority?.scopeRank ?? 1) - (b.retrievalPriority?.scopeRank ?? 1)
    || b.confidence.score - a.confidence.score || rank(b) - rank(a) || (b.timestamp || 0) - (a.timestamp || 0) || a.url.localeCompare(b.url));
  const sources = scored.slice(0, sourceLimit).map((source, index) => ({ id: `S${index + 1}`, ...source }));
  const communityCount = sources.filter(({ origin }) => origin === "community").length;
  const knowledgeCount = sources.filter(({ origin }) => origin === "knowledge").length;
  const recentCount = sources.filter(({ recent }) => recent).length;
  const reasons = [];
  if (sources.length) {
    reasons.push(`筛出 ${sources.length} 条可追溯的相关资料；是否能回答问题需结合原文分析，命中数量不代表事实已被证实`);
    if (communityCount) reasons.push(`${communityCount} 条独立社区来源只代表用户说法，同帖评论不重复计数`);
    if (sources.some(({ stale }) => stale)) reasons.push("部分来源距今超过 180 天，适用学期、校区和规则可能已变化");
    if (sources.some(({ timestamp }) => timestamp === null)) reasons.push("部分资料缺少可确认时间，不能据此判断是否仍适用");
    if (sources.some(({ uncertainty }) => uncertainty)) reasons.push("部分原文包含推测、转述或传闻，不能转换为已确认的事实");
  } else {
    reasons.push("未找到与本次检索词相关、可追溯且包含陈述性内容的资料");
    if (excluded.questionOrEmpty) reasons.push("求助帖、纯问句和空内容没有作为答案证据");
  }
  return {
    query, school, relatedQueries: matchers.map(({ query }) => query), sources, excluded,
    coverage: {
      consideredItems: consideredItems.length, consideredKnowledge: consideredKnowledge.length,
      candidateCount: consideredItems.length + consideredKnowledge.length,
      eligibleCount: selected.length, shownCount: sources.length, sourceLimit, limited: selected.length > sources.length,
      excludedCount: Object.values(excluded).reduce((sum, count) => sum + count, 0), aggregatedComments, aggregatedItems,
    },
    assessment: { level: sources.length ? "caution" : "insufficient", label: sources.length ? "相关资料，待分析核实" : "证据不足", reasons, communityCount, knowledgeCount, recentCount },
    policy: { relevanceMeaning: "多检索词的文本相关度，不是可信概率或答案正确性", confidenceMeaning: "证据评分用于比较来源，不是事实正确概率", recentDays: RECENT_DAYS, staleDays: STALE_DAYS, purpose: "research-candidates", independentUnit: "community-thread", maxItems: 240 },
  };
}

/** An immediate, cited original extract ranked by evidence, without an AI call. */
export function buildRankedSourceAnswer(evidence = {}, { now = Date.now() } = {}) {
  const query = evidence.query || "", school = evidence.school || "";
  const original = Array.isArray(evidence.sources) ? evidence.sources : [];
  const queryDetails = sourceClaimDetails({ query, school });
  const enriched = original.map(source => ({ ...source,
    answerRelevance: researchAnswerRelevance({ query, school, text: source.answerText || source.text, context: source.context || source.title }),
    ...(Array.isArray(source.statements) ? { statements: source.statements.map(statement => ({ ...statement,
      answerRelevance: researchAnswerRelevance({ query, school, text: statement.text, context: statement.context }),
    })) } : {}),
  }));
  const rescored = annotateSourceConfidence(enriched, { query, school, now });
  const scored = rescored.map((source, index) => ({ ...source,
    confidence: original[index].confidence || source.confidence,
    ...(source.statements ? { statements: source.statements.map((record, recordIndex) => ({ ...record,
      confidence: original[index].statements?.[recordIndex]?.confidence || record.confidence,
    })) } : {}),
  }));
  const candidates = [];
  for (const source of scored) {
    if (typeof source.id !== "string" || !safeUrl(source.url)) continue;
    const records = Array.isArray(source.statements) && source.statements.length ? source.statements : [source];
    for (const record of records) {
      const statement = researchStatement(record.text || source.answerText || "");
      if (!statement || researchAnswerRelevance({ query, school, text: statement, context: record.context || source.context || source.title }) !== "direct") continue;
      candidates.push({ source, record, text: statement, confidence: record.confidence || source.confidence,
        details: sourceClaimDetails({ text: statement, context: record.context || source.context, query, school }, queryDetails) });
    }
  }
  candidates.sort((a, b) => b.confidence.score - a.confidence.score || (b.record.timestamp || 0) - (a.record.timestamp || 0) || a.source.id.localeCompare(b.source.id));
  const chosen = candidates[0];
  const point = candidate => ({ text: candidate.text, sourceIds: [candidate.source.id],
    quotes: [{ sourceId: candidate.source.id, text: candidate.text.slice(0, 240) }],
    confidence: candidate.confidence, sourceTime: candidate.record.time || candidate.source.time || "",
    sourceScope: sourceScopeNames({ text: candidate.text, context: candidate.record.context || candidate.source.context, school }),
  });
  const lead = chosen ? point(chosen) : null;
  const conflicts = [];
  if (chosen?.details.timeKey) {
    for (const other of candidates.slice(1)) {
      if (conflicts.length >= 2 || !other.details.timeKey || other.details.timeKey === chosen.details.timeKey) continue;
      const namedScope = chosen.details.scopes.length === 1 && other.details.scopes.length === 1 && chosen.details.scopes[0] === other.details.scopes[0];
      const sameContext = !chosen.details.scopes.length && !other.details.scopes.length && chosen.details.contextKey && chosen.details.contextKey === other.details.contextKey;
      if ((!namedScope && !sameContext) || other.details.topicKey !== chosen.details.topicKey || other.details.eventKey !== chosen.details.eventKey) continue;
      const sourceIds = [...new Set([chosen.source.id, other.source.id])];
      conflicts.push({ text: `${namedScope ? `${chosen.details.scopes[0]}的相关来源` : "同一话题的回复"}给出了不同时间：“${chosen.text.slice(0, 100)}”与“${other.text.slice(0, 100)}”。请结合各自日期和适用条件对照。`, sourceIds,
        quotes: [point(chosen).quotes[0], point(other).quotes[0]], scope: sourceIds.length === 1 ? "same-thread" : "cross-source" });
    }
  }
  const caveats = ["按证据评分优先展示直接回答的原文；评分不是事实正确概率。"];
  if (chosen?.record.uncertainty || (chosen && RESEARCH_UNCERTAINTY.test(chosen.text))) caveats.push("摘录包含原作者的推测或转述，保留其原意。");
  const chosenTimestamp = chosen?.record.timestamp;
  if (chosen && (!Number.isFinite(chosenTimestamp) || now - chosenTimestamp > STALE_DAYS * DAY)) caveats.push(lead.sourceTime ? `所选原文日期为${lead.sourceTime}，当前安排可能已调整。` : "所选原文缺少可确认日期，不能据此判断当前安排。");
  return { mode: "research", analysisStatus: "fallback", answerOrigin: "ranked-sources", fallback: true,
    title: lead ? "来源摘录" : "已取得相关资料", summary: lead?.text || "已保留相关来源，目前没有直接回答这一问题的陈述。",
    lead, points: lead ? [lead] : [], comparisons: [], conflicts, gaps: lead ? [] : ["还需要直接回应问题的原文。"], followUps: [], caveats,
    sourceCount: lead ? 1 : 0, rankedSourceCount: original.length, confidence: lead?.confidence || null,
  };
}

function excerpt(text, limit = 360) {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit);
  const boundary = Math.max(prefix.lastIndexOf("。"), prefix.lastIndexOf("；"), prefix.lastIndexOf("\n"));
  return `${prefix.slice(0, boundary >= limit / 2 ? boundary + 1 : limit)}…`;
}

/** Local fallback only quotes selected evidence; it never invents a combined campus rule. */
export function buildLocalAnswer(evidence) {
  const sources = Array.isArray(evidence?.sources) ? evidence.sources : [];
  if (!sources.length) return {
    mode: "local", summary: "暂时没有找到足以回答这个问题的可靠资料。可以补充地点、业务名称等关键词，或查看学校相关部门的通知。",
    points: [], caveats: ["没有把搜索命中、求助帖或无关内容当作答案。"],
  };
  const knowledge = sources.filter((source) => source.origin === "knowledge");
  const preferred = knowledge.length ? [...knowledge, ...sources.filter((source) => source.origin !== "knowledge")] : sources;
  const points = preferred.map((source) => ({
    text: `${source.origin === "knowledge" ? "维护资料摘录" : "社区原文摘录（待核实）"}：“${excerpt(source.text)}”`,
    sourceIds: [source.id],
  }));
  const caveats = [...(evidence.assessment?.reasons || [])];
  if (knowledge.length) caveats.push("人工维护记录和链接不等于学校背书；办理前请确认原始页面及适用校区、日期。");
  if (sources.some((source) => source.origin === "community")) caveats.push("社区摘录代表发帖者的说法；不同说法可能对应不同时间或校区，请向相关部门核实。");
  return {
    mode: "local",
    summary: knowledge.length ? `根据人工维护资料：“${excerpt(knowledge[0].text, 260)}”` : "找到相关社区线索，以下是保留原意的摘录，仍需向学校核实。",
    points, caveats: [...new Set(caveats)],
  };
}
