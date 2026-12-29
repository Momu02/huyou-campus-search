import { planFuzzyQueries } from "./query.mjs";

const DAY = 86_400_000;
const UNCERTAIN = /听说|据说|传闻|应该|好像|可能|大概|似乎|不确定|印象中|未证实|待核实|我认为|我觉得/u;
const TIME = /(?:(早上|上午|中午|下午|晚上|晚间|凌晨)\s*)?([01]?\d|2[0-3]|[零一二三四五六七八九十两]{1,3})\s*(?:[:：]\s*([0-5]\d)|点(半|整)?|时)/gu;

function text(value) { return String(value ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim(); }
function compact(value) { return text(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""); }
function validUrl(value) { try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password; } catch { return false; } }

/** Explicit scope labels only. Missing scope is never equated with a named site. */
export function sourceScopeNames({ text: value = "", context = "", school = "" } = {}) {
  const collect = raw => {
    let cleaned = text(raw).replace(/的/gu, "");
    if (school) cleaned = cleaned.split(school).join("");
    const result = new Set();
    for (const match of cleaned.matchAll(/([\p{Script=Han}\p{L}\p{N}]{2,16}?)(?:校区|(?:菜鸟|京东|顺丰|中通|圆通|韵达|申通|极兔)?(?:快递站|驿站|快递点|取件点)|快递)/gu)) {
      const name = match[1].split(/(?:今天|明天|昨天|现在|请问|想问|知道|在|到|去|说)/u).at(-1);
      if (name && !/^(?:学校|校园|本校|校内|校外|我们|这个|那个|这边|那边|附近)$/u.test(name)) result.add(name);
    }
    return [...result].sort();
  };
  const own = collect(value);
  return own.length ? own : collect(context);
}

function chineseHour(value) {
  if (/^\d+$/u.test(value)) return Number(value);
  const digits = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (value === "十") return 10;
  if (value.includes("十")) {
    const [tens, units] = value.split("十");
    return (tens ? digits[tens] : 1) * 10 + (units ? digits[units] : 0);
  }
  return digits[value];
}

function timeClaims(value) {
  return [...text(value).matchAll(TIME)].map(([, period, rawHour, rawMinute, half]) => {
    let hour = chineseHour(rawHour);
    if (!Number.isFinite(hour) || hour > 23) return "";
    if (["下午", "晚上", "晚间"].includes(period) && hour < 12) hour += 12;
    if (period === "凌晨" && hour === 12) hour = 0;
    const minute = rawMinute || (half === "半" ? "30" : "00");
    const qualifier = hour < 12 && ["早上", "上午", "凌晨"].includes(period) ? "am" : "";
    return `${hour}:${minute}${qualifier}`;
  }).filter(Boolean).join("|");
}

export function sourceClaimDetails({ text: value = "", context = "", query = "", school = "" } = {}, queryDetails = {}) {
  return {
    scopes: sourceScopeNames({ text: value, context, school }),
    timeKey: timeClaims(value),
    contextKey: compact(context),
    topicKey: queryDetails.topicKey ?? planFuzzyQueries(query).coreTerms.map(compact).join("|"),
    eventKey: queryDetails.eventKey ?? (/关门|下班|打烊|闭馆/u.test(query) ? "closing" : /开门|上班|开馆/u.test(query) ? "opening" : "claim"),
  };
}

function statementRecords(source) {
  return Array.isArray(source?.statements) && source.statements.length ? source.statements : [source];
}

function isDirect(record, source) {
  return record?.directAnswer === true || record?.answerRelevance === "direct"
    || (!Array.isArray(source.statements) && source.directAnswer === true);
}

function claimKey(source, record, options) {
  const { query, school } = options;
  if (source.origin !== "community" || !isDirect(record, source) || record.uncertainty || UNCERTAIN.test(record.text || "")) return "";
  const details = sourceClaimDetails({ text: record.text, context: record.context, query, school }, options);
  if (details.scopes.length > 1) return "";
  if (details.timeKey && details.scopes.length !== 1) return "";
  const claim = details.timeKey ? `time:${details.timeKey}` : compact(record.text);
  if (!claim) return "";
  // Unnamed sites require the exact same parent topic, instead of treating all
  // anonymous "8点" replies in a school as independent confirmation.
  const scope = details.scopes.length ? details.scopes : [details.contextKey || "unspecified"];
  return JSON.stringify([compact(source.school || school), details.topicKey, scope, details.eventKey, claim]);
}

function ageOf(record, now) {
  const stamp = Number(record.timestamp);
  if (record.timestamp !== null && record.timestamp !== undefined && Number.isFinite(stamp) && stamp >= Date.UTC(2000, 0, 1) && stamp <= now + DAY) return Math.floor((now - stamp) / DAY);
  return null;
}

function scoreRecord(source, record, peers, options) {
  const reasons = [];
  let score = 0;
  const add = (amount, reason) => { score += amount; reasons.push(`${reason}（${amount > 0 ? "+" : ""}${amount}）`); };
  if (validUrl(record.url || source.url)) add(15, "原文链接可追溯");
  const direct = isDirect(record, source);
  if (direct) add(30, "原文直接回答当前问题");
  else if ((record.answerRelevance || source.answerRelevance) === "context") add(0, "仅提供背景信息");
  else add(5, "与主题有关，未直接回答问题");
  const relevance = Math.max(0, Math.min(1, Number(source.relevance) || 0));
  if (relevance > 0) add(Math.round(relevance * 15), "与问题主题的文字匹配");
  const age = ageOf(record, options.now);
  if (age === null) add(-7, "缺少可确认的来源日期");
  else if (age < 0) add(-10, "来源日期晚于检索日期");
  else if (age <= 90) add(15, "来源日期在近90天内");
  else if (age <= 180) add(8, "来源日期在近180天内");
  else add(-10, "来源超过180天，安排可能变化");
  const scope = sourceScopeNames({ text: record.text, context: record.context, school: options.school });
  if (scope.length === 1) add(8, "明确标注适用校区或站点");
  if (direct && record.context) add(8, "回复有对应的父帖主题");
  if (source.origin === "knowledge" && validUrl(source.url)) add(12, "学校匹配的人工维护资料");
  const uncertain = Boolean(record.uncertainty) || UNCERTAIN.test(record.text || "");
  if (uncertain) add(-18, "原文包含推测、转述或个人判断");
  const independent = Math.max(0, (peers?.size || 1) - 1);
  if (independent) add(Math.min(12, independent * 6), `相同范围下另有${independent}个独立帖子给出同一说法`);
  // Recency, metadata and repeated hearsay cannot turn background into an answer.
  if (!direct) score = Math.min(score, 59);
  if ((record.answerRelevance || source.answerRelevance) === "context") score = Math.min(score, 39);
  if (uncertain || age === null || age > 180 || age < 0) score = Math.min(score, 69);
  if (!scope.length && /几点|何时|什么时候|时间|关门|开门|闭馆|开馆|下班|上班|打烊|在哪|哪里|位置|地址|地点|几楼/u.test(options.query)) {
    score = Math.min(score, 74);
    reasons.push("未注明具体校区或站点，证据评分最高74");
  }
  score = Math.max(0, Math.min(100, Math.round(score)));
  const level = score >= 75 ? "high" : score >= 50 ? "medium" : "low";
  return { score, level, label: level === "high" ? "较高" : level === "medium" ? "中等" : "较低", reasons };
}

/** Transparent evidence comparison score; never a probability of factual truth. */
export function annotateSourceConfidence(sources, { query = "", school = "", now = Date.now() } = {}) {
  const metadata = sourceClaimDetails({ query, school });
  const options = { query: text(query), school: text(school), now: Number.isFinite(Number(now)) ? Number(now) : Date.now(), topicKey: metadata.topicKey, eventKey: metadata.eventKey };
  const candidates = (Array.isArray(sources) ? sources : []).filter(source => source && typeof source === "object");
  const corroboration = new Map();
  for (const source of candidates) {
    const thread = source.feedId || source.url;
    if (!thread) continue;
    for (const record of statementRecords(source)) {
      const key = claimKey(source, record, options);
      if (!key) continue;
      if (!corroboration.has(key)) corroboration.set(key, new Set());
      corroboration.get(key).add(String(thread));
    }
  }
  return candidates.map(source => {
    const records = statementRecords(source).map(record => ({ ...record, confidence: scoreRecord(source, record, corroboration.get(claimKey(source, record, options)), options) }));
    const direct = records.filter(record => isDirect(record, source));
    const preferred = (direct.length ? direct : records).slice().sort((a, b) => b.confidence.score - a.confidence.score)[0];
    const confidence = preferred?.confidence || { score: 0, level: "low", label: "较低", reasons: ["缺少可用陈述"] };
    return { ...source, ...(Array.isArray(source.statements) ? { statements: records } : {}), confidence };
  });
}
