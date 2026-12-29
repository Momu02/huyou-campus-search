const TOPICS = [
  ["图书馆", ["图书馆", "借书", "还书", "借阅"]],
  ["校园网", ["校园网", "校园网络", "连网", "联网", "wifi"]],
  ["校园卡", ["校园卡", "饭卡", "一卡通"]],
  ["宿舍", ["宿舍", "寝室", "宿管"]],
  ["食堂", ["食堂", "吃饭", "餐厅"]],
  ["选课", ["选课", "退课", "补选"]],
  ["校车", ["校车", "班车"]],
  ["快递", ["快递", "驿站"]],
  ["补考", ["补考", "挂科"]],
  ["打印", ["打印", "复印"]],
];

export function planQuery(query) {
  const original = String(query).trim();
  const lower = original.toLowerCase();
  const topic = TOPICS.find(([, aliases]) => aliases.some(alias => lower.includes(alias)));
  return { original, fallback: topic && topic[0] !== original ? topic[0] : "" };
}

// Vocabulary mappings expand matching only; they make no claims about a school.
const FUZZY_TOPICS = [
  ["图书馆", ["图书馆", "借书", "还书", "借阅"]],
  ["校园网", ["校园网", "校园网络", "wifi", "联网", "连网", "宽带"]],
  ["校园卡", ["校园卡", "一卡通", "饭卡", "学生卡"]],
  ["宿舍", ["宿舍", "寝室", "宿管"]],
  ["食堂", ["食堂", "饭堂", "餐厅", "吃饭"]],
  ["选课", ["选课", "退课", "补选"]],
  ["校车", ["校车", "班车"]],
  ["快递", ["快递", "驿站", "取件", "快递站", "快递驿站", "收件", "取快递"]],
  ["补考", ["补考", "挂科"]],
  ["打印", ["打印", "复印"]],
  ["近代史", ["近代史", "中国近现代史纲要", "史纲", "近现代史纲要"]],
];
const CLOSE_TERMS = ["关门", "下班", "打烊", "闭馆", "停业", "停止营业", "停止服务", "停止取件"];
const OPEN_TERMS = ["开门", "上班", "开馆", "开始营业", "开始服务", "开始取件"];
const INTENTS = [
  { id: "closing", pattern: /关门|下班|打烊|闭馆|停业|停止(?:营业|服务|取件)/u, terms: CLOSE_TERMS, label: "关门和下班的说法" },
  { id: "opening", pattern: /开门|上班|开馆|开始(?:营业|服务|取件)/u, terms: OPEN_TERMS, label: "开门和上班的说法" },
  { id: "location", pattern: /哪里|在哪|地址|地点|位置|几楼|怎么走|路线/u, terms: ["位置", "在哪", "地址", "地点"], label: "位置和地点" },
  { id: "cost", pattern: /多少钱|费用|收费|价格|价钱|花费|免费|要钱/u, terms: ["收费", "价格", "费用", "免费"], label: "费用和价格" },
];
const TIME_INTENT = { id: "time", terms: ["时间", "安排"], label: "时间安排" };
const TIME_QUESTION = /几点|几时|何时|什么时候|多晚|时段|时间|营业到|开放到|还开着|还营业/u;
const CLOCK = /(?:[01]?\d|2[0-3])\s*[:：]\s*[0-5]\d|(?:[01]?\d|2[0-3]|[零一二三四五六七八九十两]{1,3})\s*(?:点(?:半|整)?|时)/u;
const STOP_WORDS = new Set([
  "请问", "请教", "有人", "知道", "谁知道", "有没有", "想问", "想知道", "求助", "求问", "帮忙", "一下", "谢谢", "有关", "关于",
  "什么", "怎么", "如何", "哪个", "哪些", "哪里", "何时", "什么时候", "几点", "多少", "多少钱", "要钱", "是不是", "是否", "能否", "可不可以", "能不能",
  "学校", "校园", "校内", "老师", "教师", "课程", "推荐", "评价", "给分", "评分", "选谁", "好过", "比较", "选择", "办理", "了解", "地方",
  "发放", "申请", "领取", "报名", "预约", "报销", "提交", "审核", "开放", "关闭", "操作", "连接", "使用", "开通", "补办", "挂失", "流程", "方法",
  "时间", "地点", "位置", "地址", "费用", "收费", "价格", "价钱", "花费", "免费", "上班", "下班", "开门", "关门", "开馆", "闭馆", "营业", "打烊", "停业",
]);
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

// These are course names/aliases, never assumed assessment standards. Keeping
// their identity together prevents ICU from widening 核心力量 to 核心 or 力量.
const SPORT_COURSES = [
  ["核心力量训练", ["核心力量训练", "核心力量"]], ["体能拓展", ["体能拓展", "体拓"]],
  ["乒乓球", ["乒乓球"]], ["羽毛球", ["羽毛球"]], ["健美操", ["健美操"]],
  ["体育舞蹈", ["体育舞蹈"]], ["健美", ["健美"]], ["排球", ["排球"]],
  ["篮球", ["篮球"]], ["网球", ["网球"]], ["瑜伽", ["瑜伽"]],
  ["武术", ["武术"]], ["游泳", ["游泳"]], ["健跑", ["健跑"]],
];
const COURSE_LEVELS = { 一: "1", 二: "2", 三: "3", 四: "4", i: "1", ii: "2", iii: "3", iv: "4" };

function courseMentions(value) {
  const text = normalized(value, 6000), matches = [];
  for (const [name, aliases] of SPORT_COURSES) for (const alias of aliases) {
    const pattern = new RegExp(`${alias}\\s*(iv|iii|ii|i|[1-4一二三四])?(?!\\d)`, "gu");
    for (const match of text.matchAll(pattern)) matches.push({ name, aliases, alias, level: COURSE_LEVELS[match[1]] || match[1] || "", index: match.index, length: match[0].length });
  }
  matches.sort((a, b) => a.index - b.index || b.length - a.length);
  const retained = [];
  for (const match of matches) {
    if (retained.some(other => match.index >= other.index && match.index < other.index + other.length)) continue;
    // An exercise description in another class is not the course of that name.
    if (match.name === "核心力量训练") {
      const before = text.slice(Math.max(0, match.index - 12), match.index);
      const after = text.slice(match.index + match.length, match.index + match.length + 8);
      if (/(?:做|练|练练|锻炼|一些|也就是|增强|提高|提升|加强)\s*$/u.test(before) || /^的?(?:动作|肌群|练习)/u.test(after)) continue;
    }
    retained.push(match);
  }
  return retained;
}

/** Requested course identities; a later account of previously taken courses is background. */
export function courseQueryFocus(query) {
  const text = normalized(query, 500).replace(/\[[^\]\r\n]{1,24}\]/gu, " ");
  const requested = text.split(/(?:上|下|这)?半?学期(?:已经|已|选过|选的|上过)|(?:以前|之前|已经|曾经|上学期).{0,6}(?:上|选|修|学)过/u)[0];
  const seen = new Set();
  return courseMentions(requested).filter(course => {
    if (seen.has(course.name)) return false;
    seen.add(course.name);
    return true;
  }).map(({ name, aliases, alias, level }) => ({ name, aliases, alias, level }));
}

/** Only explicit names/known course identities are scope anchors, never broad intent words. */
export function queryScopeAnchors(query) {
  const text = normalized(query, 500).replace(/有人知道|有谁知道|谁知道|想问问|想问|请问|问问|有没有人|有没有|有无人|上过|选过|修过|知道|觉得/gu, " ");
  const people = [];
  for (const match of text.matchAll(/老师|教授|讲师/gu)) {
    const prefix = text.slice(0, match.index);
    const parts = [...segmenter.segment(prefix)];
    const last = parts.at(-1);
    if (!last?.isWordLike || !/^[\p{Script=Han}]{1,4}$/u.test(last.segment)) continue;
    let name = last.segment;
    if (name.length === 1) for (let index = parts.length - 2; index >= 0 && name.length < 4; index--) {
      const part = parts[index];
      if (!part.isWordLike || part.segment.length !== 1 || /[的有我他她跟由找问选和与及是过在上这那哪]/u.test(part.segment)) break;
      name = part.segment + name;
    }
    const preceding = prefix.slice(0, prefix.length - name.length);
    const compound = /(?:欧阳|司马|上官|诸葛|夏侯|东方|皇甫|尉迟|公孙|慕容|司徒|司空|令狐)$/u.exec(preceding);
    if (compound && name.length <= 2) name = compound[0] + name;
    if (!name || /哪个|哪位|什么|选谁|各位|所有|其他|别的|体育|课程|这位|那位|学科/u.test(name) || /[学课史]$/u.test(name)) continue;
    people.push({ kind: "person", name, terms: name.length === 1 ? [`${name}${match[0]}`] : [name, `${name}${match[0]}`] });
  }
  const courses = courseQueryFocus(query).map(course => ({ kind: "course", name: `${course.name}${course.level}`, terms: [...new Set([`${course.name}${course.level}`, ...course.aliases])] }));
  return [...people, ...courses].filter((anchor, index, all) => all.findIndex(other => other.kind === anchor.kind && other.name === anchor.name) === index);
}

export function matchesQueryScope(query, { text = "", context = "" } = {}) {
  const anchors = queryScopeAnchors(query), joined = `${normalized(text)}\n${normalized(context)}`;
  const people = anchors.filter(anchor => anchor.kind === "person");
  const ownPeople = people.length ? queryScopeAnchors(text).filter(anchor => anchor.kind === "person") : [];
  if (ownPeople.length && !ownPeople.some(person => people.some(anchor => anchor.name === person.name))) return false;
  if (people.length && !people.some(anchor => anchor.terms.some(term => contains(joined, term)))) return false;
  if (anchors.some(anchor => anchor.kind === "course") && ["none", "mismatch"].includes(courseScopeMatch(query, { text, context }))) return false;
  return true;
}

/** Preserve explicit course/level attribution before evaluating an answer. */
export function courseScopeMatch(query, { text = "", context = "" } = {}) {
  const requested = courseQueryFocus(query);
  if (!requested.length) return "none";
  const own = courseMentions(text), parent = courseMentions(context);
  let broad = false;
  for (const course of requested) {
    const ownMatches = own.filter(item => item.name === course.name);
    const parentMatches = parent.filter(item => item.name === course.name);
    const candidates = ownMatches.length ? ownMatches : parentMatches;
    if (!candidates.length) continue;
    const numbered = candidates.filter(item => item.level);
    if (course.level && numbered.length && !numbered.some(item => item.level === course.level)) continue;
    if (ownMatches.length) {
      if (!course.level || ownMatches.some(item => item.level === course.level)) return "exact";
      if (parentMatches.some(item => item.level) && !parentMatches.some(item => item.level === course.level)) continue;
      if (parentMatches.some(item => item.level === course.level) && !parentMatches.some(item => item.level && item.level !== course.level)) return "exact";
      broad = true;
    } else if (!own.length && new Set(parent.map(item => item.name)).size === 1
      && (!course.level || new Set(numbered.map(item => item.level)).size === 1 && numbered[0].level === course.level)) return "exact";
    else broad = true;
  }
  return broad ? "broad" : own.length || parent.length ? "mismatch" : "none";
}

function normalized(value, limit = 12000) {
  return String(value ?? "").normalize("NFKC").replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim().toLocaleLowerCase("zh-CN").slice(0, limit);
}

function compact(value) { return normalized(value).replace(/[^\p{L}\p{N}]+/gu, ""); }

function contains(value, term) {
  const needle = compact(term);
  return needle.length > 0 && compact(value).includes(needle);
}

function queryFeatures(query) {
  const original = String(query ?? "").normalize("NFKC").replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 500);
  const text = normalized(original, 500);
  const courses = courseQueryFocus(text);
  const topics = courses.length ? courses.map(course => [`${course.name}${course.level}`, course.aliases]) : FUZZY_TOPICS.filter(([, aliases]) => aliases.some(alias => contains(text, alias)));
  const intents = INTENTS.filter(intent => intent.pattern.test(text));
  if (!intents.some(intent => ["closing", "opening"].includes(intent.id)) && TIME_QUESTION.test(text)) intents.push(TIME_INTENT);
  const words = [];
  // Remove whole question expressions before segmentation: otherwise ICU can
  // cut "快递站在哪" into "快递 / 站在 / 哪" and invent a core term "站在".
  const coreText = text.replace(/在(?:哪儿|哪里|哪)|什么地方|多少钱|什么时候|选哪个老师|哪位老师|哪个老师|怎么|如何|几点/gu, " ");
  const parts = [...segmenter.segment(coreText)];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    let value = part.segment;
    const next = parts[index + 1];
    // These characters are observed suffixes, not guessed course or people names.
    if (part.isWordLike && value.length >= 2 && next?.isWordLike && /^[学室馆站网卡楼院系处部]$/u.test(next.segment) && part.index + value.length === next.index) {
      value += next.segment;
      index++;
    }
    const word = compact(value);
    if (!part.isWordLike || word.length < 2 || STOP_WORDS.has(word)) continue;
    if (topics.some(([, aliases]) => aliases.some(alias => contains(alias, word)))) continue;
    if (intents.some(intent => intent.terms.some(term => contains(term, word)))) continue;
    if (!words.includes(word)) words.push(word);
  }
  return { original, text, topics, words: courses.length ? [] : words, intents, courses, coreTerms: [...topics.map(([topic]) => topic), ...(courses.length ? [] : words)] };
}

/** Offline phrase/alias expansion; the upstream searches each term separately. */
export function planFuzzyQueries(query, { limit = 4 } = {}) {
  const features = queryFeatures(query);
  const people = queryScopeAnchors(query).filter(anchor => anchor.kind === "person");
  const count = Number(limit);
  const bound = Number.isFinite(count) ? Math.max(1, Math.min(4, Math.floor(count))) : 4;
  const queries = [];
  const seen = new Set();
  const add = (value, kind, purpose) => {
    const term = String(value || "").normalize("NFKC").trim().replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "");
    const key = compact(term);
    if (!term || term.length > 40 || !key || /\s/u.test(term) || seen.has(key) || queries.length >= bound) return;
    seen.add(key);
    queries.push({ query: term, purpose, kind });
  };
  add(features.original, "original", "查找输入的原词或原句");
  if (people.length) {
    for (const person of people) for (const term of person.terms) add(term, "topic", "查找问题中明确提到的教师，保持对象范围");
    for (const course of features.courses) add(`${course.name}${course.level}`, "topic", "补充同一课程资料，仍须匹配教师范围");
    return { original: features.original, queries, coreTerms: people.map(person => person.name), intents: features.intents.map(({ id }) => id) };
  }
  if (features.courses.length) {
    for (const course of features.courses) {
      add(`${course.name}${course.level}`, "topic", "查找问题中明确提到的课程和级别");
      for (const alias of course.aliases) add(alias, "alias", "查找同一课程的其他写法，需核对级别");
    }
    for (const action of ["仰卧起坐", "平板支撑", "跳绳", "卧推"]) if (features.text.includes(action)) add(action, "intent", "补充动作相关讨论，并核对原帖课程归属");
    return { original: features.original, queries, coreTerms: features.coreTerms, intents: features.intents.map(({ id }) => id) };
  }
  for (const [topic] of features.topics) add(topic, "topic", `查找${topic}相关内容`);
  if (!features.topics.length) for (const word of features.words) add(word, "topic", `查找${word}相关内容`);
  for (const intent of features.intents) {
    // Event words have different recall from a long entity/question phrase.
    // Prefer natural short phrases such as "快递关门" and "快递下班" to
    // unscoped "下班" hits or several closely overlapping station aliases.
    const topic = features.topics[0]?.[0] || features.words[0] || "";
    for (const term of intent.terms.slice(0, 2)) add(`${topic}${term}`, "intent", `查找${topic}${intent.label}`);
  }
  for (const [, aliases] of features.topics) {
    for (const alias of aliases) add(alias, "alias", "查找同一主题的其他叫法");
  }
  return { original: features.original, queries, coreTerms: features.coreTerms, intents: features.intents.map(({ id }) => id) };
}

function hasIntent(intent, text, context) {
  if (intent.id === "closing" || intent.id === "opening") {
    if (intent.terms.some(term => contains(text, term))) return true;
    const opposite = intent.id === "closing" ? OPEN_TERMS : CLOSE_TERMS;
    if (opposite.some(term => contains(text, term))) return false;
    return CLOCK.test(text) && intent.terms.some(term => contains(context, term));
  }
  if (intent.id === "time") return CLOCK.test(text) || /全天|24小时|周末|工作日|星期|周[一二三四五六日天]|寒假|暑假/u.test(text);
  if (intent.id === "location") return /(?:位于|地址|地点|位置|[东西南北中](?:侧|门|区)|[一二三四五六七八九十\d]+[楼层栋号]|在.{0,12}(?:楼|门|区|馆|室|处|中心))/u.test(text);
  if (intent.id === "cost") return /免费|不收费|收费|费用|价格|(?:\d+(?:\.\d+)?|[零一二三四五六七八九十百两]+)\s*元|￥|人民币/u.test(text);
  return false;
}

/** A lexical fuzzy-match score, not vector similarity or a truth/confidence score. */
export function fuzzyMatchScore(query, { text = "", context = "" } = {}) {
  const features = queryFeatures(query);
  const body = normalized(text), parent = normalized(context, 6000);
  const joined = `${body}\n${parent}`;
  if (!features.original || !joined.trim()) return 0;
  if (!matchesQueryScope(query, { text: body, context: parent })) return 0;
  if (features.courses.length && ["none", "mismatch"].includes(courseScopeMatch(query, { text: body, context: parent }))) return 0;
  const topicHits = features.topics.filter(([, aliases]) => aliases.some(alias => contains(joined, alias)));
  if (features.topics.length && !topicHits.length) return 0;
  const wordHits = features.words.filter(word => contains(joined, word));
  if (!features.topics.length && features.words.length && !wordHits.length) return 0;
  const total = features.topics.length + features.words.length;
  if (!total) {
    if (contains(joined, features.original)) return 1;
    return features.intents.length ? Math.round(750 * features.intents.filter(intent => hasIntent(intent, body, parent)).length / features.intents.length) / 1000 : 0;
  }
  const coverage = (topicHits.length + wordHits.length) / total;
  const bodyHits = features.topics.filter(([, aliases]) => aliases.some(alias => contains(body, alias))).length
    + features.words.filter(word => contains(body, word)).length;
  const bodyCoverage = bodyHits / total;
  const intentCoverage = features.intents.length ? features.intents.filter(intent => hasIntent(intent, body, parent)).length / features.intents.length : 1;
  const exact = contains(body, features.original) ? 1 : 0;
  const score = features.intents.length
    ? 0.5 * coverage + 0.3 * intentCoverage + 0.12 * bodyCoverage + 0.04 * exact + (CLOCK.test(body) ? 0.04 : 0)
    : 0.75 * coverage + 0.15 * bodyCoverage + 0.1 * exact;
  return Math.round(Math.max(0, Math.min(1, score)) * 1000) / 1000;
}
