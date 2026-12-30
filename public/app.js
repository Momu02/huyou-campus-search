const $ = (id) => document.getElementById(id);
const form = $("searchForm");
const schoolInput = $("school");
const queryInput = $("query");
const typeSelect = $("searchType");
const searchButton = $("searchButton");
const aiInput = $("aiEnabled");
const keywordInput = $("keywordMode");
const RECENT_KEY = "campus-search:recent:v1";
const TYPES = new Map([["8", "全部"], ["2", "动态"], ["4", "集市"], ["5", "组局"], ["6", "评分"], ["7", "招人"]]);
const state = {
  token: 0, controller: null, aiController: null, moreController: null, moreLoading: false, config: null,
  researchJobId: null, researchSnapshot: null,
  demo: false, realDraft: null, restoreContext: null,
  current: null, data: null, answer: null, sources: [], baseWarnings: [],
  locationKey: "", inputKey: "", researchPartialKey: "", aiFallback: null,
};
const aiSettings = { baseline: null, loaded: false, busy: false, loading: false, requestId: 0 };
const AI_DEFAULTS = {
  groq: { endpoint: "https://api.groq.com/openai/v1/chat/completions", model: "openai/gpt-oss-20b" },
  ollama: { endpoint: "http://127.0.0.1:11434/api/chat", model: "qwen2.5:3b" },
  custom: { endpoint: "", model: "" },
  off: { endpoint: "", model: "" },
};
let configRequestId = 0;
function aiRequestId() { return globalThis.crypto?.randomUUID?.() || `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`; }

function node(tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== "") element.textContent = String(text);
  return element;
}

function safeUrl(value) {
  if (typeof value !== "string" || value.length > 2048 || !/^https?:\/\//i.test(value) || /[\u0000-\u0020\u007f\\]/u.test(value)) return "";
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && url.hostname && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
}

function externalLink(value, text, className = "") {
  const url = safeUrl(value);
  if (!url) return null;
  const link = node("a", className, text);
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function setMessage(text = "", isError = false) {
  $("message").textContent = text;
  $("message").hidden = !text;
  $("message").classList.toggle("error", isError);
  $("searchErrorActions").hidden = !text || !isError;
}

function warnings(extra = "") {
  setMessage([...state.baseWarnings, extra].filter(Boolean).join(" "));
}

function loading(active) {
  document.body.classList.toggle("is-searching", active);
  $("loadingSection").hidden = !active || (aiInput.checked && !state.demo);
  searchButton.disabled = active;
  $("cancelSearch").hidden = !active;
  searchButton.firstElementChild.textContent = active ? (aiInput.checked && !state.demo ? "分析中…" : "搜索中…") : aiInput.checked && !state.demo ? "开始分析" : "搜索";
  form.setAttribute("aria-busy", String(active));
}

function cancelRequests() {
  cancelResearchJob();
  state.token += 1;
  state.controller?.abort();
  state.aiController?.abort();
  state.moreController?.abort();
  state.controller = null;
  state.aiController = null;
  state.moreController = null;
  state.moreLoading = false;
  $("aiProgress").hidden = true;
  loading(false);
}

function clearResults(resetLayout = false) {
  if (resetLayout) document.body.classList.remove("has-results", "has-selection");
  state.current = null;
  state.data = null;
  state.answer = null;
  state.sources = [];
  state.baseWarnings = [];
  $("resultSection").hidden = true;
  $("circlePicker").hidden = true;
  $("researchSection").hidden = true;
  state.researchSnapshot = null;
  state.researchPartialKey = "";
  $("landing").hidden = document.body.classList.contains("has-results") || document.body.classList.contains("has-selection");
  if ($("sourcesPanel")) $("sourcesPanel").open = false;
  if ($("assessmentCard")?.tagName === "DETAILS") $("assessmentCard").open = false;
}

function invalidateInputs() {
  rememberInputs();
  cancelRequests();
  state.restoreContext = null;
  state.aiFallback = null;
  stopPendingResearchPresentation("问题已修改，原有来源仍可查看。");
  if (state.researchSnapshot && !["complete", "failed", "cancelled"].includes(state.researchSnapshot.status)) {
    renderResearchProcess({ ...state.researchSnapshot, status: "cancelled", stageLabel: "分析已停止" });
  }
  $("resultStaleNotice").hidden = !state.data;
  setMessage("");
  updateAiAvailability();
}

function inputKey() {
  const fields = currentFields();
  return JSON.stringify([fields.school, fields.query, fields.type, fields.mode, fields.demo]);
}

function resizeQuestion() {
  queryInput.style.height = "auto";
  queryInput.style.height = `${Math.min(180, Math.max(90, queryInput.scrollHeight || 90))}px`;
}
function rememberInputs() { state.inputKey = inputKey(); resizeQuestion(); }

function invalidateChangedInputs() {
  const next = inputKey();
  if (next === state.inputKey) return;
  state.inputKey = next;
  invalidateInputs();
}

function setDemo(enabled) {
  state.demo = enabled;
  $("demoBanner").hidden = !enabled;
  schoolInput.readOnly = enabled;
  schoolInput.title = enabled ? "示例模式使用虚构学校，点击退出示例可搜索真实学校" : "";
  updateSearchMode();
}

function currentFields() {
  const school = schoolInput.value.trim();
  const selected = state.schoolSelection || state.current || state.restoreContext;
  const sameSchool = selected?.school === school;
  return { school, query: queryInput.value.trim(), type: typeSelect.value, page: 1, circleId: sameSchool ? selected.circleId || "" : "", circleName: sameSchool ? selected.circleName || "" : "", demo: state.demo, mode: aiInput.checked ? "research" : "keyword" };
}

function savedSchool() {
  try {
    const value = JSON.parse(localStorage.getItem("campus-search:school:v1") || "null");
    if (typeof value?.school === "string" && value.school.length <= 80 && /^\d{1,30}$/.test(value.circleId) && typeof value.circleName === "string" && value.circleName.length <= 80) return value;
  } catch { /* Browser storage is optional. */ }
  return null;
}

function buildParams(context) {
  const params = new URLSearchParams({ school: context.school, q: context.query, type: context.type, page: String(context.page) });
  if (context.circleId) { params.set("circleId", context.circleId); params.set("circleName", context.circleName || context.school); }
  if (context.demo) params.set("demo", "1");
  params.set("mode", context.mode === "research" ? "research" : "keyword");
  return params;
}

function saveUrl(context) {
  const target = `${location.pathname}?${buildParams(context)}`;
  if (target !== `${location.pathname}${location.search}`) history.pushState({}, "", target);
  state.locationKey = `${location.pathname}${location.search}`;
}

function restoreUrl() {
  state.locationKey = `${location.pathname}${location.search}`;
  cancelRequests();
  clearResults(true);
  const params = new URLSearchParams(location.search);
  const demo = params.get("demo") === "1";
  state.schoolSelection = savedSchool();
  schoolInput.value = demo ? "示例大学" : (params.get("school") || state.schoolSelection?.school || "").slice(0, 80);
  queryInput.value = (params.get("q") || "").slice(0, 500);
  aiInput.checked = params.get("mode") === "research";
  keywordInput.checked = !aiInput.checked;
  typeSelect.value = TYPES.has(params.get("type")) ? params.get("type") : "8";
  setDemo(demo);
  const page = Math.max(1, Math.min(10000, Number.parseInt(params.get("page"), 10) || 1));
  const rawCircle = params.get("circleId") || "";
  const circleId = /^\d{1,30}$/.test(rawCircle) || (demo && rawCircle === "demo") ? rawCircle : "";
  state.restoreContext = { ...currentFields(), page, circleId, circleName: (params.get("circleName") || "").slice(0, 80) };
  rememberInputs();
  setMessage("");
  if (state.restoreContext.query && (state.restoreContext.school || state.restoreContext.circleId)) {
    if (state.restoreContext.mode === "research" && !demo) setMessage("问题已恢复。点击开始分析使用 AI，或切换免费搜索查看原帖。");
    else void runSearch({ ...state.restoreContext });
  }
}

async function requestJson(url, { signal, ...options } = {}, timeout = 55000) {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, headers: { Accept: "application/json", ...options.headers } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || `请求失败（HTTP ${response.status}）`);
      error.code = data.code;
      error.status = response.status;
      throw error;
    }
    return data;
  } catch (error) {
    if (timedOut) throw new Error("请求超时，请稍后重试。");
    if (error.name === "TypeError") throw new Error("无法连接搜索服务，请检查网络后重试。");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function readRecent() {
  try {
    const entries = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    return (Array.isArray(entries) ? entries : []).filter((item) => item && typeof item.school === "string" && typeof item.query === "string" && item.school.length <= 80 && item.query.length <= 500).slice(0, 6);
  } catch { return []; }
}

function renderRecent() {
  const entries = readRecent();
  $("recentSection").hidden = entries.length === 0;
  $("recentList").replaceChildren();
  for (const entry of entries) {
    const button = node("button", "recent-query");
    button.type = "button";
    button.append(node("span", "recent-query-school", entry.school), node("span", "recent-query-text", entry.query));
    button.title = `${entry.school} · ${entry.query}`;
    button.addEventListener("click", () => {
      invalidateInputs();
      setDemo(false);
      schoolInput.value = entry.school;
      queryInput.value = entry.query;
      typeSelect.value = "8";
      form.requestSubmit();
    });
    $("recentList").append(button);
  }
}

function saveRecent(context) {
  if (context.demo) return;
  const entry = { school: context.school, query: context.query };
  const entries = readRecent().filter((item) => item.school !== entry.school || item.query !== entry.query);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([entry, ...entries].slice(0, 6))); } catch { /* Browser storage can be disabled. Search still works. */ }
  renderRecent();
}

function appendHighlighted(container, value, query) {
  const text = String(value || "");
  const needle = String(query || "").trim();
  if (!needle) { container.textContent = text; return; }
  const lower = text.toLocaleLowerCase();
  const match = needle.toLocaleLowerCase();
  let cursor = 0;
  let index = lower.indexOf(match);
  while (index !== -1) {
    container.append(document.createTextNode(text.slice(cursor, index)));
    container.append(node("mark", "", text.slice(index, index + needle.length)));
    cursor = index + needle.length;
    index = lower.indexOf(match, cursor);
  }
  container.append(document.createTextNode(text.slice(cursor)));
}

function formatCount(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, number).toLocaleString("zh-CN") : "0";
}

function sourceDate(source) {
  if (source.time) return String(source.time);
  if (Number.isFinite(source.timestamp)) return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(source.timestamp);
  return "时间待确认";
}

function sourceConfidence(source) {
  const confidence = source?.confidence;
  if (!confidence || typeof confidence.score !== "number" || !Number.isFinite(confidence.score) || !["high", "medium", "low"].includes(confidence.level)) return null;
  return {
    score: Math.max(0, Math.min(100, Math.round(confidence.score))), level: confidence.level,
    label: ({ high: "较高", medium: "中等", low: "较低" })[confidence.level],
    reasons: (Array.isArray(confidence.reasons) ? confidence.reasons : []).filter(reason => typeof reason === "string" && reason.trim()).slice(0, 12),
  };
}

function confidenceDetails(source, compact = false) {
  const confidence = sourceConfidence(source);
  const details = node("details", `source-confidence${compact ? " lead-confidence" : ""}`);
  const summary = node("summary");
  const prefix = compact ? `引用 ${source.id} · ` : "";
  summary.append(node("span", `confidence-badge${confidence ? ` confidence-${confidence.level}` : " confidence-unrated"}`, confidence ? `${prefix}证据评分 ${confidence.score}/100 · ${confidence.label}` : "仅搜索命中 · 未评分"));
  const reasons = node("div", "confidence-reasons");
  if (confidence?.reasons.length) {
    const list = node("ul");
    for (const reason of confidence.reasons) list.append(node("li", "", reason));
    reasons.append(list);
  }
  reasons.append(node("p", "", confidence ? "评分用于比较证据的完整性、相关性与时效，不是事实正确的概率。" : "这条原始命中未作为回答依据，可能只是一条提问。"));
  details.append(summary, reasons);
  return details;
}

function pointSource(point) {
  const sources = state.sources.filter(source => point?.sourceIds?.includes(source.id));
  let source = sources[0];
  let record = null;
  const compact = value => String(value || "").replace(/\s+/gu, " ").trim();
  for (const candidate of sources) {
    const statements = Array.isArray(candidate.statements) ? candidate.statements : [];
    const quotes = (Array.isArray(point?.quotes) ? point.quotes : []).filter(quote => quote.sourceId === candidate.id && compact(quote.text));
    const exact = statements.filter(statement => quotes.some(quote => compact(statement.text) === compact(quote.text)));
    const matches = exact.length ? exact : statements.filter(statement => quotes.some(quote => compact(statement.text).includes(compact(quote.text))));
    if (!matches.length) continue;
    source = candidate;
    record = matches.find(statement => point.sourceTime && statement.time === point.sourceTime) || matches[0];
    break;
  }
  if (!source) return null;
  if (!record && Array.isArray(source.statements)) record = source.statements.find(statement => compact(statement.text) === compact(point?.text)) || null;
  return {
    ...source, ...(record || {}), id: source.id,
    confidence: sourceConfidence(point) ? point.confidence : sourceConfidence(record) ? record.confidence : source.confidence,
    time: typeof point?.sourceTime === "string" && point.sourceTime.trim() ? point.sourceTime : record ? record.time || "" : source.time,
    timestamp: record ? record.timestamp ?? null : source.timestamp,
    author: record ? record.author || "校园用户" : source.author,
    context: record ? record.context || "" : source.context,
  };
}

function appendLeadConfidence(container, point) {
  const source = pointSource(point);
  if (!sourceConfidence(source)) return;
  if (source) container.append(confidenceDetails(source, true));
}

function normalizeSources(data) {
  const sources = Array.isArray(data.evidence?.sources) ? data.evidence.sources : [];
  return sources.filter((source) => source && typeof source.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(source.id)).map((source) => ({ ...source }));
}

function appendExpandableText(container, value, limit = 180) {
  const text = String(value || "");
  const content = node("span", "inline-excerpt", text.length > limit ? `${text.slice(0, limit)}…` : text);
  container.append(content);
  if (text.length <= limit) return;
  const toggle = node("button", "expand-text", "展开全文");
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", "false");
  toggle.addEventListener("click", () => {
    const expanded = toggle.getAttribute("aria-expanded") !== "true";
    content.textContent = expanded ? text : `${text.slice(0, limit)}…`;
    toggle.textContent = expanded ? "收起" : "展开全文";
    toggle.setAttribute("aria-expanded", String(expanded));
  });
  container.append(toggle);
}

function citationLink(id) {
  const link = node("a", "source-citation", id);
  link.href = `#source-${id}`;
  link.setAttribute("aria-label", `查看来源 ${id}`);
  link.addEventListener("click", (event) => {
    event.preventDefault();
    const target = $(`source-${id}`);
    if (!target) return;
    if ($("sourcesPanel")) $("sourcesPanel").open = true;
    if (target.classList.contains("thread-source")) {
      const extraStatements = target.querySelector(".source-additional-statements");
      if (extraStatements) extraStatements.open = true;
    } else target.querySelector('.expand-text[aria-expanded="false"]')?.click();
    history.replaceState(history.state, "", `#source-${id}`);
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "start", behavior: "instant" });
  });
  return link;
}

function pointContent(point, isAi) {
  const source = state.sources.find(item => point?.sourceIds?.includes(item.id));
  // Local mode shows the original source, without repeating generated wrappers.
  return !isAi && source ? source.text : String(point?.text || "");
}

function appendCitations(container, point) {
  for (const id of [...new Set(point?.sourceIds || [])]) {
    if (state.sources.some(source => source.id === id)) container.append(citationLink(id));
  }
}

function renderResearchAnswer(answer) {
  const analysisFailed = answer.analysisStatus === "failed" || state.data?.research?.analysisStatus === "failed";
  const fallback = Boolean(answer.fallback || /^ranked-sources?$/u.test(answer.answerOrigin || ""));
  const analysisPending = answer.analysisStatus === "pending" || state.data?.research?.analysisStatus === "pending";
  const points = Array.isArray(answer.points) ? answer.points : [];
  const lead = (!analysisFailed || fallback) && answer.lead && points.some(point => point.text === answer.lead.text && JSON.stringify(point.sourceIds) === JSON.stringify(answer.lead.sourceIds)) ? answer.lead : null;
  const summary = fallback && lead ? lead.text : fallback && analysisPending ? "相关资料已取得，AI 正在逐条分析与问题有关的内容。" : fallback && analysisFailed ? "相关来源已保留，AI 分析暂未完成，可继续查看来源或重试。" : answer.summary || "现有资料还不足以形成可靠结论。";
  const isScopeSummary = /^(?:以下|本次|本轮|这份)?(?:分析|结论|回答)?(?:基于|根据)|^以下分析/u.test(summary.trim());
  $("answerSummary").classList.toggle("research-summary-note", (!lead && isScopeSummary) || (analysisFailed && !fallback));
  const summaryText = node("p", "research-summary-text");
  if (fallback) appendExpandableText(summaryText, summary, 320);
  else summaryText.textContent = summary;
  if (lead) appendCitations(summaryText, lead);
  $("answerSummary").replaceChildren(summaryText);
  if (analysisFailed || (analysisPending && fallback)) {
    const note = node("details", "answer-service-note");
    note.append(node("summary", "", analysisFailed ? "AI 补充分析未完成" : "AI 正在补充分析，可先阅读来源"));
    const serviceError = answer.analysisError || answer.serviceError || state.researchSnapshot?.error;
    if (serviceError) note.append(node("p", "", serviceError));
    note.append(node("p", "", analysisFailed ? "已保留可引用的来源线索，可重试分析；重试不重新检索。" : "下面先展示按证据评分筛选的原文线索，AI 完成后会更新综合分析。"));
    $("answerSummary").append(note);
  }
  $("answerMode").hidden = false;
  $("answerMode").textContent = fallback ? "来源摘录" : analysisFailed ? "资料已保留" : "AI 检索分析";
  $("answerLeadMeta").replaceChildren();
  if (lead) {
    const meta = $("answerLeadMeta");
    appendLeadConfidence(meta, lead);
    const source = pointSource(lead);
    if (source && fallback) {
      meta.append(node("span", "", `${source.author || source.title || "来源"} · ${sourceDate(source)}`));
      if (source.context) {
        const context = String(source.context).replace(/\s+/gu, " ").trim();
        meta.append(node("span", "lead-context", `原帖话题：${context.length > 80 ? `${context.slice(0, 80)}…` : context}`));
      }
    } else if (lead.sourceIds?.length > 1) meta.append(node("span", "", `${formatCount(lead.sourceIds.length)} 条引用来源`));
  }
  $("answerPoints").replaceChildren();
  const bodyPoints = lead ? points.filter(point => point.text !== lead.text || JSON.stringify(point.sourceIds) !== JSON.stringify(lead.sourceIds)) : points;
  for (const [index, point] of bodyPoints.entries()) {
    const item = node("li", "research-point");
    const label = node("span", "research-point-label", String(index + 1).padStart(2, "0"));
    label.setAttribute("aria-hidden", "true");
    const content = node("div", "research-point-content");
    content.append(document.createTextNode(String(point.text || "")));
    appendCitations(content, point);
    item.append(label, content);
    $("answerPoints").append(item);
  }
  $("answerPoints").hidden = bodyPoints.length === 0;
  const research = state.data?.research || {};
  const sourceCount = answer.sourceCount ?? research.analysisSourceCount ?? state.sources.length;
  $("answerCoverage").textContent = `${formatCount(research.searches?.length || research.plan?.queries?.length || 0)} 个检索方向 · ${formatCount(research.uniqueItemCount ?? state.data?.items?.length)} 条内容 · ${fallback || analysisFailed ? `保留 ${formatCount(state.sources.length)} 条来源` : `分析 ${formatCount(sourceCount)} 条来源`}`;
  const comparisons = $("researchComparisons");
  comparisons.replaceChildren();
  for (const [index, comparison] of (Array.isArray(answer.comparisons) ? answer.comparisons : []).entries()) {
    const card = node("section", "comparison-card");
    const heading = node("div", "comparison-heading");
    const label = node("span", "comparison-index", String(index + 1).padStart(2, "0"));
    label.setAttribute("aria-hidden", "true");
    heading.append(label, node("h4", "comparison-name", comparison.name || "相关对象"));
    card.append(heading);
    const list = node("dl", "comparison-dimensions");
    for (const dimension of Array.isArray(comparison.dimensions) ? comparison.dimensions : []) {
      const row = node("div");
      const detail = node("dd", "", dimension.text || "现有资料未说明");
      appendCitations(detail, dimension);
      row.append(node("dt", "", dimension.label || "资料说明"), detail);
      list.append(row);
    }
    card.append(list);
    comparisons.append(card);
  }
  comparisons.hidden = !comparisons.childElementCount;
  const conflicts = Array.isArray(answer.conflicts) ? answer.conflicts : [];
  // Ranked-source fallbacks retain real evidence gaps; service errors are separate.
  const gaps = !analysisPending && (!analysisFailed || fallback) && Array.isArray(answer.gaps) ? answer.gaps : [];
  $("researchConflicts").replaceChildren();
  $("researchGaps").replaceChildren();
  if (conflicts.length) {
    $("researchConflicts").append(node("h4", "", "存在分歧"));
    for (const conflict of conflicts) {
      const paragraph = node("p");
      if (conflict.scope === "same-thread") paragraph.append(node("span", "conflict-scope", "同帖不同意见"));
      paragraph.append(document.createTextNode(String(conflict.text || "")));
      appendCitations(paragraph, conflict);
      $("researchConflicts").append(paragraph);
    }
  }
  if (gaps.length) {
    $("researchGaps").append(node("h4", "", "还缺少的信息"));
    const list = node("ul");
    for (const gap of gaps) list.append(node("li", "", gap));
    $("researchGaps").append(list);
  }
  $("researchUncertainty").hidden = !conflicts.length && !gaps.length;
  $("researchUncertainty").open = !points.length && gaps.length > 0;
  $("researchUncertaintyTitle").textContent = conflicts.length ? "分歧与资料缺口" : "还缺少哪些信息";
  const followUps = $("researchFollowUps");
  followUps.replaceChildren();
  const followUpQuestions = (Array.isArray(answer.followUps) ? answer.followUps : []).map(question => String(question || "").trim()).filter(question => question && !/^(?:请问)?(?:你更在意|您更在意|你想重点|您想重点|是否有指定|是否需要|你是否|您是否|你希望|您希望)/u.test(question));
  for (const question of followUpQuestions.slice(0, 4)) {
    const button = node("button", "follow-up-button", question);
    button.type = "button";
    button.addEventListener("click", () => {
      const originalQuestion = String(state.current?.query || state.data?.query || queryInput.value.trim());
      const supplement = `\n进一步了解：${question.slice(0, 240)}`;
      const context = { ...state.current, query: `${originalQuestion.slice(0, 500 - supplement.length)}${supplement}`, page: 1, mode: "research" };
      queryInput.value = context.query;
      void runSearch(context);
    });
    followUps.append(button);
  }
  followUps.hidden = !followUps.childElementCount;
  $("answerCaveats").replaceChildren();
  for (const caveat of [...new Set(answer.caveats || [])]) $("answerCaveats").append(node("p", "", caveat));
  $("answerFooter").textContent = fallback ? "以上直接摘自来源，尚未经 AI 综合比较；重要安排请结合原帖和学校最新通知确认。" : analysisFailed ? "原帖已保留，尚未形成 AI 分析结论。重试分析只使用已取得的资料，不会重新检索。" : "结论基于本次检索到的来源，社区评价仅供参考；最新安排以学校通知为准。";
  $("copyAnswer").disabled = !answer.summary && !points.length;
}

function renderAnswer(answer = {}) {
  const expandedSections = new Set([...$("answerPoints").querySelectorAll("details[open][data-answer-section]")].map(details => details.dataset.answerSection));
  state.answer = answer;
  const isResearch = answer.mode === "research";
  $("answerCard").classList.toggle("research-answer", isResearch);
  const rankedFallback = Boolean(answer.fallback || /^ranked-sources?$/u.test(answer.answerOrigin || ""));
  $("answer-title").textContent = isResearch ? rankedFallback || answer.analysisStatus === "failed" || state.data?.research?.analysisStatus === "failed" ? "来源线索" : "分析结论" : state.data?.matching?.mode === "fuzzy" ? "相关线索" : "搜索答案";
  for (const id of ["researchComparisons", "researchUncertainty", "researchFollowUps"]) $(id).hidden = true;
  if (isResearch) { renderResearchAnswer(answer); return; }
  $("answerSummary").classList.remove("research-summary-note");
  const isAi = answer.mode === "ai";
  const points = Array.isArray(answer.points) ? answer.points : [];
  const first = points[0];
  const firstSource = pointSource(first);
  const lead = first ? pointContent(first, isAi) : "暂时没有可用答案";
  $("answerSummary").replaceChildren();
  appendExpandableText($("answerSummary"), lead, 180);
  $("answerMode").textContent = isAi ? "AI 整理" : firstSource?.origin === "knowledge" ? "资料摘录" : firstSource ? "社区摘录" : "证据不足";
  $("answerMode").hidden = !first;
  const meta = $("answerLeadMeta");
  if (meta) {
    meta.replaceChildren();
    if (firstSource) {
      meta.append(node("span", "", `${firstSource.origin === "knowledge" ? "本地资料" : firstSource.author || "社区用户"} · ${sourceDate(firstSource)}`));
      for (const id of [...new Set(first.sourceIds || [])]) if (state.sources.some(source => source.id === id)) meta.append(citationLink(id));
      appendLeadConfidence(meta, first);
      if (state.data?.matching?.mode === "fuzzy" && firstSource.context) {
        const context = String(firstSource.context).replace(/\s+/gu, " ").trim();
        meta.append(node("span", "lead-context", `原帖话题：${context.length > 80 ? `${context.slice(0, 80)}…` : context}`));
      }
    } else meta.textContent = "试试更短的关键词，或查看学校公告。";
  }
  $("answerPoints").replaceChildren();
  const appendPointGroup = (key, label, entries, ai = false) => {
    if (!entries.length) return;
    const li = node("li", "more-answer-points");
    const details = node("details");
    details.dataset.answerSection = key;
    details.open = expandedSections.has(key);
    details.append(node("summary", "", `${label}（${formatCount(entries.length)}）`));
    for (const point of entries) {
      const paragraph = node("p");
      appendExpandableText(paragraph, pointContent(point, ai), 160);
      for (const id of [...new Set(point.sourceIds || [])]) if (state.sources.some(source => source.id === id)) paragraph.append(citationLink(id));
      details.append(paragraph);
    }
    li.append(details);
    $("answerPoints").append(li);
  };
  // AI summaries stay concise; every screened source remains accessible below.
  if (isAi) {
    appendPointGroup("ai", "更多要点", points.slice(1), true);
    appendPointGroup("clues", "全部线索", state.sources.map(source => ({ text: source.text, sourceIds: [source.id] })));
  } else {
    appendPointGroup("clues", "其他线索", points.slice(1));
  }
  $("answerCoverage").textContent = `根据已加载内容筛出 ${formatCount(state.sources.length)} 条线索${isAi ? ` · AI 根据其中 ${formatCount(answer.sourceCount ?? Math.min(8, state.sources.length))} 条归纳 ${formatCount(points.length)} 个要点` : ""}`;
  $("answerPoints").hidden = !$("answerPoints").childElementCount;
  $("answerCaveats").replaceChildren();
  const reasons = new Set(state.data?.evidence?.assessment?.reasons || []);
  for (const caveat of [...new Set(answer.caveats || [])]) if (!reasons.has(caveat)) $("answerCaveats").append(node("p", "", caveat));
  $("answerFooter").textContent = isAi ? "AI 根据来源归纳，请核对原文。" : "涉及时间和办事规则，请以学校最新通知为准。";
  $("copyAnswer").disabled = !answer.summary;
}

function renderAssessment(assessment = {}) {
  const level = ["insufficient", "caution", "supported"].includes(assessment.level) ? assessment.level : "insufficient";
  const lead = state.answer?.lead || state.answer?.points?.[0];
  const leadSource = pointSource(lead) || state.sources.find(source => sourceConfidence(source));
  const confidence = sourceConfidence(leadSource);
  $("assessmentLevel").className = `assessment-level ${confidence ? `confidence-${confidence.level}` : level}`;
  const label = level === "caution" ? "待核实" : assessment.label || "资料不足";
  $("assessmentLevel").textContent = `${confidence ? `证据评分${confidence.label}` : label}${state.sources.some(source => source.stale) ? " · 含旧资料" : ""}`;
  $("evidenceCounts").replaceChildren();
  for (const [value, label] of [[assessment.communityCount, "社区线索"], [assessment.knowledgeCount, "本地资料"], [assessment.recentCount, "近 90 天"]]) {
    const group = node("div");
    group.append(node("strong", "", formatCount(value)), node("small", "", label));
    $("evidenceCounts").append(group);
  }
  $("assessmentReasons").replaceChildren();
  const reasons = Array.isArray(assessment.reasons) ? assessment.reasons : ["目前证据有限，建议查看学校最新通知。"];
  for (const reason of reasons) $("assessmentReasons").append(node("li", "", reason));
  const matching = state.data?.matching;
  if (matching?.mode === "fuzzy" && Array.isArray(matching.queries)) $("assessmentReasons").append(node("li", "", `匹配表达：${matching.queries.join("、")}。各方向已合并去重，数量不代表全部内容。`));
}

function appendSourceImages(container, material = {}) {
  const images = [], urls = new Set();
  for (const image of Array.isArray(material.images) ? material.images : []) {
    if (image?.kind !== "image") continue;
    const url = safeUrl(image.url);
    if (!url || !url.startsWith("https://") || urls.has(url)) continue;
    urls.add(url); images.push(url);
  }
  const imageCount = Math.max(images.length, Number.isSafeInteger(material.imageCount) && material.imageCount > 0 ? material.imageCount : 0);
  if (!imageCount) return;
  const group = node("div", "source-images");
  if (images.length) {
    const gallery = node("div", "source-image-gallery");
    const showImages = node("button", "plain-button load-source-images", `加载 ${images.length} 张来源图片 ↗`);
    showImages.type = "button";
    showImages.addEventListener("click", () => {
      if (showImages.disabled) return;
      showImages.disabled = true;
      showImages.hidden = true;
      images.forEach((url, index) => {
        const link = externalLink(url, "", "source-image-link");
        link.referrerPolicy = "no-referrer";
        link.setAttribute("aria-label", `查看${material.author || "原作者"}的第 ${index + 1} 张原图`);
        const thumbnail = node("img");
        Object.assign(thumbnail, { src: url, alt: `${material.author || "原作者"}分享的图片 ${index + 1}`, loading: "lazy", decoding: "async", referrerPolicy: "no-referrer", width: 88, height: 88 });
        thumbnail.addEventListener("error", () => { thumbnail.hidden = true; if (!link.querySelector("span")) link.append(node("span", "", "查看原图 ↗")); });
        link.append(thumbnail); gallery.append(link);
      });
    });
    group.append(showImages, gallery, node("p", "source-image-note", "加载后将直接访问图片源网站，对方可能获得你的 IP 等访问数据。"));
  }
  if (!material.imageTextStatus || material.imageTextStatus === "unread") group.append(node("p", "source-image-note", images.length ? "含图片，文字尚未识别" : "含图片，文字尚未识别；请打开原内容查看"));
  container.append(group);
}

function createSourceCard(source, item = null) {
  const card = node("article", "source-card");
  const statements = Array.isArray(source.statements) && source.statements.length > 1 ? source.statements : null;
  if (statements) card.classList.add("thread-source");
  card.id = `source-${source.id}`;
  card.tabIndex = -1;
  const top = node("div", "source-top");
  top.append(node("span", "source-id", source.id));
  const title = node("div", "source-title");
  title.append(node("h4", "", statements ? `同帖讨论 · ${formatCount(statements.length)} 条陈述` : source.origin === "knowledge" ? source.title || "本地资料" : source.author || "校园用户"));
  const meta = node("p", "source-meta");
  meta.append(node("span", "source-date", sourceDate(source)), node("span", "source-origin", source.origin === "knowledge" ? "本地资料" : "狐友社区"));
  title.append(meta);
  top.append(title, node("span", `source-kind${source.origin === "knowledge" ? " knowledge" : ""}`, source.kind || "动态"));
  card.append(top);
  card.append(confidenceDetails(source));
  const parentContent = source.context || item?.parentContent;
  if (!statements && parentContent) {
    const parent = node("details", "source-parent-details");
    parent.append(node("summary", "", "展开原动态上下文"), node("p", "source-parent", parentContent));
    card.append(parent);
  }
  if (statements) {
    const list = node("div", "source-statements");
    const appendStatement = (container, statement) => {
      const entry = node("section", "source-statement");
      const meta = node("p", "source-statement-meta");
      meta.append(node("span", "source-author", statement.author || "校园用户"), node("span", "source-date", sourceDate(statement)));
      entry.append(meta);
      if (sourceConfidence(statement)) entry.append(confidenceDetails({ ...statement, id: source.id }));
      const text = node("p", "source-statement-text");
      appendExpandableText(text, statement.text || "暂无陈述正文，请查看原文。", 140);
      entry.append(text);
      appendSourceImages(entry, statement);
      if (statement.context) {
        const context = node("details", "source-parent-details");
        const contextText = node("p", "source-parent");
        appendExpandableText(contextText, statement.context, 220);
        context.append(node("summary", "", "这条陈述的原帖上下文"), contextText);
        entry.append(context);
      }
      container.append(entry);
    };
    for (const statement of statements.slice(0, 3)) appendStatement(list, statement);
    if (statements.length > 3) {
      const extra = node("details", "source-additional-statements");
      extra.append(node("summary", "", `其余 ${formatCount(statements.length - 3)} 条陈述`));
      for (const statement of statements.slice(3)) appendStatement(extra, statement);
      list.append(extra);
    }
    card.append(list);
  } else {
    const text = node("p", "source-text");
    appendExpandableText(text, source.text || "暂无正文，请查看原文。", 220);
    card.append(text);
    appendSourceImages(card, source);
  }
  const bottom = node("div", "source-bottom");
  const signals = node("details", "source-details");
  signals.append(node("summary", "", "来源信息"));
  for (const signal of Array.isArray(source.signals) && source.signals.length ? source.signals : ["未经独立核实"]) signals.append(node("p", "", signal));
  bottom.append(signals);
  const link = externalLink(source.url, state.demo ? "查看示例链接 ↗" : "查看原内容 ↗");
  bottom.append(link || node("span", "source-unavailable", "暂无可用原文链接"));
  card.append(bottom);
  return card;
}

function renderSources(data) {
  $("resultList").replaceChildren();
  const items = Array.isArray(data.items) ? data.items : [];
  const sourceTexts = new Set(state.sources.map((source) => String(source.text || "")));
  const sourceUrls = new Set(state.sources.filter((source) => source.origin !== "knowledge").map((source) => safeUrl(source.url)).filter(Boolean));
  const sourceRecords = new Set(state.sources.flatMap(source => source.feedId ? (Array.isArray(source.statements) && source.statements.length ? source.statements : [source]).map(statement => `${source.feedId}:${statement.commentId || ""}`) : []));
  let total = state.sources.length;
  for (const source of state.sources) {
    const original = source.origin === "community" ? items.find(item => source.feedId && String(item.feedId) === source.feedId && String(item.commentId || "") === String(source.commentId || "")) || items.find(item => String(item.content || "") === source.text) || items.find(item => safeUrl(item.url) && safeUrl(item.url) === safeUrl(source.url)) : null;
    $("resultList").append(createSourceCard(source, original));
  }
  let extraIndex = 0;
  for (const item of items) {
    const represented = item.feedId ? sourceRecords.has(`${item.feedId}:${item.commentId || ""}`) : sourceTexts.has(String(item.content || ""));
    const hasImages = (Array.isArray(item.images) && item.images.length > 0) || item.imageCount > 0;
    if (represented || (!hasImages && (sourceTexts.has(String(item.content || "")) || (safeUrl(item.url) && sourceUrls.has(safeUrl(item.url)))))) continue;
    extraIndex += 1;
    total += 1;
    $("resultList").append(createSourceCard({ id: `P${extraIndex}`, title: `${item.author || "校园用户"}的${item.kind || "分享"}`, text: item.highlightedText || item.content, author: item.author, time: item.time, kind: item.kind, origin: "community", url: item.url, images: item.images, imageCount: item.imageCount, imageTextStatus: item.imageTextStatus, signals: ["原始搜索命中，未作为答案依据"] }, item));
  }
  $("sourceCount").textContent = formatCount(total);
  if (!total) {
    const empty = node("div", "empty-state");
    empty.append(node("strong", "", "没有找到相关内容"), node("p", "", data.research ? "本次检索未取得可用原帖，可查看分析中的资料缺口。" : "换个关键词试试。"));
    $("resultList").append(empty);
  }
}

function renderTabs(data) {
  $("resultTabs").replaceChildren();
  const rawTabs = Array.isArray(data.tabs) && data.tabs.length ? data.tabs : [{ type: "8", name: "全部" }, { type: "2", name: "动态" }, { type: "4", name: "集市" }];
  const tabs = new Map();
  tabs.set("8", { type: "8", name: "全部" });
  for (const tab of rawTabs) if (TYPES.has(String(tab.type))) tabs.set(String(tab.type), tab);
  if (!tabs.has(state.current.type)) tabs.set(state.current.type, { type: state.current.type, name: TYPES.get(state.current.type) });
  for (const [type, tab] of tabs) {
    const button = node("button", type === state.current.type ? "active" : "", tab.name || TYPES.get(type));
    button.type = "button";
    button.setAttribute("aria-current", type === state.current.type ? "true" : "false");
    button.addEventListener("click", () => {
      if (!state.current || type === state.current.type) return;
      typeSelect.value = type;
      runSearch({ ...state.current, type, page: 1 });
    });
    $("resultTabs").append(button);
  }
}

function resultCoverage(data) {
  const coverage = data.coverage || {};
  const currentPage = Number(coverage.currentPage) || Number(data.page) || 1;
  return {
    totalCount: coverage.totalCount ?? data.pageInfo?.totalCount,
    loadedCount: coverage.loadedCount ?? (Array.isArray(data.items) ? data.items.length : 0),
    currentPage,
    windowStartPage: Number(coverage.windowStartPage) || currentPage,
    canLoadMore: Boolean(coverage.canLoadMore ?? data.pageInfo?.hasMore) && Boolean(data.searchId),
    nextStartsNewGroup: Boolean(coverage.nextStartsNewGroup),
  };
}

function renderLoadMore(data, error = "") {
  $("loadMoreSection").hidden = Boolean(data.research || data.answer?.mode === "research");
  if ($("loadMoreSection").hidden) return;
  const coverage = resultCoverage(data);
  const range = coverage.windowStartPage === coverage.currentPage ? `${coverage.currentPage}` : `${coverage.windowStartPage}–${coverage.currentPage}`;
  const multipleQueries = data.matching?.mode === "fuzzy" && data.matching.queries?.length > 1;
  const button = $("loadMore");
  button.hidden = !coverage.canLoadMore;
  button.disabled = state.moreLoading;
  button.textContent = state.moreLoading ? "加载中…" : error ? "重试加载" : coverage.nextStartsNewGroup ? "继续下一组结果" : "加载更多结果";
  $("loadMoreSection").setAttribute("aria-busy", String(state.moreLoading));
  $("loadMoreNote").textContent = coverage.canLoadMore ? multipleQueries ? "每次推进相关词下一页，最多读取 4 页" : coverage.nextStartsNewGroup ? "下一组从下一页开始" : "每次加载下一页" : "已无更多结果";
  $("loadMoreStatus").classList.toggle("error", Boolean(error));
  $("loadMoreStatus").textContent = error || `第 ${range} ${multipleQueries ? "轮" : "页"} · 已加载 ${formatCount(coverage.loadedCount)} 条`;
}

function renderResults(data, context, { preserveView = false, researchSnapshot = null } = {}) {
  const scrollPosition = preserveView ? { x: window.scrollX, y: window.scrollY } : null;
  document.body.classList.add("has-results");
  state.data = data;
  $("resultStaleNotice").hidden = true;
  state.current = { ...context, page: Number(data.page) || context.page, circleId: data.circle?.circleId || context.circleId, circleName: data.circle?.name || context.circleName };
  if (!context.demo && /^\d{1,30}$/.test(String(state.current.circleId || ""))) {
    state.schoolSelection = { school: context.school, circleId: state.current.circleId, circleName: state.current.circleName };
    try { localStorage.setItem("campus-search:school:v1", JSON.stringify(state.schoolSelection)); } catch { /* Search works without storage. */ }
  }
  $("selectedCircle").hidden = !state.current.circleId || Boolean(context.demo);
  $("selectedCircleName").textContent = state.current.circleName || "已选校园圈";
  state.sources = normalizeSources(data);
  $("landing").hidden = true;
  $("circlePicker").hidden = true;
  $("resultSection").hidden = false;
  $("result-title").textContent = data.query || context.query;
  $("resultEyebrow").hidden = true;
  const coverage = resultCoverage(data);
  $("resultMeta").textContent = data.research ? [data.circle?.name || context.school, state.sources.length ? `${formatCount(state.sources.length)} 条来源可查` : "暂无可引用资料"].join(" · ") : [data.circle?.name || context.school, data.matching?.mode === "fuzzy" && data.matching.queries?.length > 1 ? "模糊匹配" : coverage.totalCount !== null && coverage.totalCount !== undefined ? `共 ${formatCount(coverage.totalCount)} 条命中` : "", `${coverage.windowStartPage > 1 ? "本组已加载" : "已加载"} ${formatCount(coverage.loadedCount)} 条`].filter(Boolean).join(" · ");
  const circleUrl = safeUrl(data.circle?.url);
  $("circleLink").hidden = !circleUrl || context.demo;
  if (circleUrl) $("circleLink").href = circleUrl;
  renderAnswer(data.answer);
  renderAssessment(data.evidence?.assessment);
  renderSources(data);
  const fuzzy = data.matching?.mode === "fuzzy";
  const showMatchingPosts = fuzzy && !state.sources.some(source => source.directAnswer);
  $("answerCard").hidden = showMatchingPosts;
  $("sourcesLabel").textContent = fuzzy ? "匹配的原帖" : "查看原帖";
  $("matchingDescription").hidden = !fuzzy;
  $("matchingDescription").textContent = fuzzy ? `检索表达：${(data.matching.queries || []).join("、")}。已合并重复内容，主帖回复未全部展开。` : "";
  if (showMatchingPosts) $("sourcesPanel").open = true;
  renderTabs(data);
  renderLoadMore(data);
  if (data.research) renderResearchProcess(researchSnapshot || {
    jobId: state.researchSnapshot?.jobId,
    status: data.research.analysisStatus === "pending" ? "analyzing" : data.research.analysisStatus === "failed" ? "failed" : "complete",
    plan: data.research.plan, searches: data.research.searches, result: data,
  });
  saveUrl(state.current);
  if (scrollPosition) window.scrollTo({ left: scrollPosition.x, top: scrollPosition.y, behavior: "instant" });
}

function renderCirclePicker(data, context) {
  document.body.classList.add("has-selection");
  $("circlePicker").hidden = false;
  $("selectedCircle").hidden = true;
  $("resultSection").hidden = true;
  $("landing").hidden = true;
  $("circleOptions").replaceChildren();
  const circles = Array.isArray(data.circles) ? data.circles : [];
  $("circle-picker-title").textContent = circles.length ? "选择学校圈子" : "没有找到学校圈子";
  $("circlePicker").querySelector(".section-copy").textContent = circles.length ? "选择对应校园圈，本次搜索会自动继续。选好后，下次无需重复选择。" : "试试学校全称，或为这所学校补充本地知识资料。";
  if (!circles.length) {
    const empty = node("div", "empty-state");
    empty.style.gridColumn = "1 / -1";
    empty.append(node("strong", "", "检查学校名称后重试"));
    $("circleOptions").append(empty);
    setMessage("");
    saveUrl(context);
    return;
  }
  for (const circle of circles) {
    const button = node("button", "circle-option");
    button.type = "button";
    button.append(node("span", "circle-avatar", String(circle.name || "校").slice(0, 1)));
    const text = node("span");
    text.append(node("strong", "", circle.name || "未命名圈子"), node("small", "", [circle.feedCount != null ? `${formatCount(circle.feedCount)} 条动态` : "", circle.userCount != null ? `${formatCount(circle.userCount)} 位成员` : ""].filter(Boolean).join(" · ") || "点击选择此圈子"));
    button.append(text);
    button.addEventListener("click", () => runSearch({ ...context, circleId: String(circle.circleId || ""), circleName: circle.name || "", page: 1 }));
    $("circleOptions").append(button);
  }
  setMessage("");
  saveUrl(context);
}

function aiReadiness() {
  const config = state.config;
  if (!config) return { kind: "retry", title: "暂时无法检测 AI 状态", text: "免费搜索仍可使用，可以稍后重试 AI 状态检测。", action: "重新检测" };
  const account = config.account;
  if (account?.enabled && !account.user) return { kind: "account", title: "登录后可启用 AI", text: "免费搜索无需登录。登录后可配置自己的 API，或使用已开通的平台 AI。", action: "登录使用 AI" };
  if (account?.enabled && aiSource() === "platform" && !account.user?.isMember) return { kind: "account", title: "平台 AI 需要有效会员", text: "可在账户中管理会员，或切换为自己的 API；免费搜索始终开放。", action: "账户与 API" };
  if (account?.enabled && aiSource() === "platform" && (account.platformEnabled === false || account.user?.platformAccess === false || (Number.isFinite(account.user?.credits) && account.user.credits <= 0))) {
    return { kind: "account", title: "平台 AI 暂不可用", text: "平台服务、权限或可用次数不足。可以在账户中切换自己的 API，当前仍可免费搜索原帖。", action: "账户与 API" };
  }
  if (!config.ai?.enabled) {
    const managed = config.ai?.managed || config.ai?.localSettings === false;
    return { kind: managed ? "managed" : "configure", title: "AI 服务尚未配置", text: managed ? "此站点暂未启用 AI。仍可免费搜索相关原帖，部署者可在服务端配置模型。" : "先免费查找相关内容；配置接口地址、模型和密钥后，就能使用 AI 分析。", action: managed ? "查看配置说明" : "配置 AI 服务" };
  }
  return null;
}

function updateAiAvailability() {
  const readiness = aiReadiness();
  const showNotice = !state.demo && Boolean(readiness) && (aiInput.checked || Boolean(state.aiFallback));
  $("aiSetupNotice").hidden = !showNotice;
  if (showNotice) {
    $("aiSetupTitle").textContent = state.aiFallback ? "已切换免费搜索" : readiness.title;
    $("aiSetupText").textContent = readiness.text;
    $("setupAiAction").textContent = readiness.action;
  }
  $("configureAi").hidden = state.demo;
  $("aiStatus").textContent = readiness?.action || (state.config?.ai?.managed ? "AI 已就绪 · 服务信息" : "AI 已就绪 · 设置");
}

async function openAiSetup() {
  const readiness = aiReadiness();
  if (readiness?.kind === "retry") { await loadConfig(); updateAiAvailability(); return; }
  if (readiness?.kind === "account") { window.campusAccount?.open(); return; }
  void openSettings(true);
}

function updateSearchMode() {
  const research = aiInput.checked && !state.demo;
  $("modeDescription").textContent = state.demo ? "虚构示例，不调用真实搜索接口或 AI。" : research ? "AI 将检索多个相关方向，并给出带来源的分析。" : "免费搜索相关原帖，无需登录，也不消耗 AI 额度。";
  $("aiPrivacy").hidden = !research || !state.config?.ai?.enabled;
  $("aiConsentRow").hidden = !research || !state.config?.ai?.enabled;
  queryInput.maxLength = 500;
  if (!document.body.classList.contains("is-searching")) searchButton.firstElementChild.textContent = research ? "开始分析" : "搜索";
  updateAiAvailability();
}

function hasAiConsent() {
  if ($("aiConsent").checked) return true;
  setMessage("请先勾选 AI 数据处理说明；也可以直接使用免费搜索。", true);
  $("aiConsent").focus();
  return false;
}

function cancelResearchJob() {
  const jobId = state.researchJobId;
  state.researchJobId = null;
  if (!jobId) return;
  void fetch("/api/research/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobId }), keepalive: true }).catch(() => {});
}

function stopPendingResearchPresentation(message) {
  if (state.data?.research?.analysisStatus !== "pending") return;
  state.data.research = { ...state.data.research, analysisStatus: "failed" };
  state.data.answer = { ...state.data.answer, analysisStatus: "failed", analysisError: message };
  state.researchPartialKey = "";
  renderAnswer(state.data.answer);
  renderAssessment(state.data.evidence?.assessment);
}

function renderResearchProcess(snapshot) {
  state.researchSnapshot = snapshot;
  const status = snapshot.status || "planning";
  const complete = status === "complete";
  const stopped = ["complete", "failed", "cancelled"].includes(status);
  const plan = snapshot.plan || {};
  const searches = Array.isArray(snapshot.searches) ? snapshot.searches : [];
  const progress = snapshot.progress || {};
  const metadata = snapshot.result?.research || {};
  $("researchSection").hidden = false;
  $("researchProcess").open = !complete;
  $("cancelResearch").hidden = stopped;
  $("retryResearch").hidden = !(metadata.analysisStatus === "failed" && snapshot.jobId && ["failed", "cancelled"].includes(status));
  $("researchStage").textContent = complete ? "检索过程" : snapshot.stageLabel || ({ planning: "理解问题与规划方向", searching: "查找相关内容", analyzing: "比较来源与分析", failed: "本次分析未完成", cancelled: "分析已停止" }[status] || "正在分析");
  $("researchProgress").textContent = progress.totalQueries ? `${formatCount(progress.completedQueries)} / ${formatCount(progress.totalQueries)} 个方向 · 已读取 ${formatCount(progress.loadedCount)} 条` : complete ? `${formatCount(searches.length)} 个方向 · ${formatCount(metadata.uniqueItemCount)} 条内容` : "";
  const stepIndex = { planning: 0, searching: 1, analyzing: 2, complete: 3 }[status] ?? -1;
  [...$("researchSteps").children].forEach((step, index) => {
    step.classList.toggle("active", index === stepIndex);
    step.classList.toggle("done", index < stepIndex);
    if (index === stepIndex) step.setAttribute("aria-current", "step"); else step.removeAttribute("aria-current");
  });
  $("researchIntent").textContent = plan.intent || "识别主题、相关说法与比较方向。";
  $("researchQueries").replaceChildren();
  for (const direction of Array.isArray(plan.queries) ? plan.queries : []) {
    const search = searches.find(item => item.query === direction.query);
    const row = node("div", "research-query-row");
    const text = node("div");
    text.append(node("strong", "", direction.query), node("span", "", direction.purpose || "相关内容"));
    const stats = node("span", "research-query-stats");
    stats.textContent = search ? search.state === "skipped" ? "未扩展" : search.error ? search.loadedCount ? "部分读取失败" : "读取失败" : search.state === "pending" ? "待检索" : `${formatCount(search.loadedCount)} 条 · ${formatCount(search.pages)} 页${search.hasMore ? " · 仍有未读" : ""}` : status === "planning" ? "待检索" : "检索中";
    if (search?.error) stats.title = String(search.error);
    else if (search?.skipReason) stats.title = String(search.skipReason);
    row.append(text, stats);
    $("researchQueries").append(row);
  }
  const notes = Array.isArray(metadata.notes) ? metadata.notes : [];
  $("researchScope").textContent = ["首轮各方向最多 2 页，余量按需补查至 4 页；总计最多 12 次页面请求。平台搜索片段不含所有主帖回复。", ...notes].join(" ");
  if (snapshot.error) $("researchScope").textContent += ` ${snapshot.error}`;
}

function waitForResearch(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException("Aborted", "AbortError")); return; }
    const abort = () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, milliseconds);
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function runResearch(context, token, controller) {
  if (!state.config) await loadConfig();
  if (token !== state.token || controller.signal.aborted) return;
  if (!hasAiConsent()) { $("landing").hidden = false; return; }
  if (!state.config?.ai?.enabled) {
    setMessage("当前 AI 尚未启用。本机运行可在设置中配置；公共部署需由部署者启用。", true);
    updateAiAvailability();
    $("landing").hidden = !state.data;
    return;
  }
  renderResearchProcess({ status: "planning", searches: [], progress: {} });
  const deadline = Date.now() + 360000;
  const started = await requestJson("/api/research", { method: "POST", signal: controller.signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ school: context.school, query: context.query, circleId: context.circleId || undefined, circleName: context.circleName || undefined, searchType: context.type, demo: false, aiConsent: $("aiConsent").checked, requestId: aiRequestId() }) }, 30000);
  if (token !== state.token || controller.signal.aborted) {
    if (started.jobId) void fetch("/api/research/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobId: started.jobId }), keepalive: true }).catch(() => {});
    return;
  }
  if (started.needSelection) { $("researchSection").hidden = true; renderCirclePicker(started, context); return; }
  if (!started.jobId) throw new Error("AI 检索未能开始，请重试。");
  state.researchJobId = started.jobId;
  await pollResearch(started.jobId, context, token, controller, deadline);
}

async function pollResearch(jobId, context, token, controller, deadline = Date.now() + 360000) {
  while (token === state.token && !controller.signal.aborted) {
    if (Date.now() >= deadline) throw new Error("分析耗时较长，已停止本次任务。请稍后重新分析。");
    const snapshot = await requestJson(`/api/research?${new URLSearchParams({ jobId })}`, { signal: controller.signal }, 15000);
    if (token !== state.token || controller.signal.aborted) return;
    if (!snapshot.jobId) snapshot.jobId = jobId;
    renderResearchProcess(snapshot);
    if (snapshot.status === "analyzing" && snapshot.result) {
      const presentationKey = JSON.stringify([jobId, snapshot.result.research?.analysisStatus, snapshot.result.evidence?.sources?.length || 0, snapshot.result.answer]);
      if (presentationKey !== state.researchPartialKey) {
        state.researchPartialKey = presentationKey;
        state.baseWarnings = [snapshot.result.warning].filter(Boolean);
        renderResults(snapshot.result, context, { preserveView: Boolean(state.data), researchSnapshot: snapshot });
        warnings();
      }
    }
    if (snapshot.status === "complete") {
      state.researchJobId = null;
      if (!snapshot.result) throw new Error("分析完成，但未返回结果，请重试。");
      state.baseWarnings = [snapshot.result.warning].filter(Boolean);
      renderResults(snapshot.result, context, { preserveView: Boolean(state.data), researchSnapshot: snapshot });
      saveRecent(context);
      warnings();
      return;
    }
    if (["failed", "cancelled"].includes(snapshot.status)) {
      state.researchJobId = null;
      if (snapshot.result) {
        state.baseWarnings = [snapshot.result.warning].filter(Boolean);
        renderResults(snapshot.result, context, { preserveView: Boolean(state.data), researchSnapshot: snapshot });
        if (snapshot.status === "failed") {
          saveRecent(context);
          warnings();
          return;
        }
      }
      throw new Error(snapshot.error || (snapshot.status === "cancelled" ? "分析已停止，可重新开始。" : "AI 检索与分析未完成，请重试。"));
    }
    await waitForResearch(750, controller.signal);
  }
}

async function retryResearchAnalysis() {
  const previous = state.researchSnapshot;
  const previousData = state.data;
  const context = state.current && { ...state.current };
  if (!previous?.jobId || !context || previousData?.research?.analysisStatus !== "failed" || state.controller) return;
  if (!hasAiConsent()) return;
  cancelRequests();
  const token = state.token;
  const controller = new AbortController();
  state.controller = controller;
  loading(true);
  setMessage("");
  renderResearchProcess({ ...previous, status: "analyzing", stageLabel: "正在使用已取得的资料重新分析", error: undefined });
  try {
    const started = await requestJson("/api/research/retry", { method: "POST", signal: controller.signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobId: previous.jobId, aiConsent: $("aiConsent").checked, requestId: aiRequestId() }) }, 30000);
    if (token !== state.token || controller.signal.aborted) {
      if (started.jobId) void fetch("/api/research/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobId: started.jobId }), keepalive: true }).catch(() => {});
      return;
    }
    if (!started.jobId) throw new Error("未能开始重试分析，请稍后重试。");
    state.researchJobId = started.jobId;
    await pollResearch(started.jobId, context, token, controller);
  } catch (error) {
    if (token !== state.token || controller.signal.aborted || error.name === "AbortError") return;
    cancelResearchJob();
    stopPendingResearchPresentation(error.message || "补充分析未完成，来源已保留。");
    if (state.researchSnapshot?.status !== "failed") renderResearchProcess({ ...previous, status: "failed", stageLabel: "重试分析未完成", error: error.message });
    if (state.data?.answer?.fallback) warnings();
    else setMessage(error.message || "重试分析未完成，已保留原有资料。", true);
    if (error.code === "AI_NOT_CONFIGURED") updateAiAvailability();
  } finally {
    if (token === state.token && state.controller === controller) { loading(false); state.controller = null; }
  }
}

async function runSearch(context = currentFields()) {
  context = { ...context };
  rememberInputs();
  if (!context.school && !context.circleId) { setMessage("请输入学校全称。", true); schoolInput.focus(); return; }
  if (!context.query) { setMessage("输入你想了解的问题或关键词。", true); queryInput.focus(); return; }
  if (context.query.length > 500) { setMessage("问题最多输入 500 字，请精简后再搜索。", true); queryInput.focus(); return; }
  let research = context.mode === "research" && !context.demo;
  if (research) {
    const intentToken = state.token;
    if (!state.config) await loadConfig();
    if (state.token !== intentToken) return;
    const readiness = aiReadiness();
    if (readiness) {
      state.aiFallback = readiness;
      context.mode = "keyword";
      research = false;
      keywordInput.checked = true;
      aiInput.checked = false;
      updateSearchMode();
    }
  }
  cancelRequests();
  const token = state.token;
  const controller = new AbortController();
  state.controller = controller;
  state.restoreContext = null;
  $("circlePicker").hidden = true;
  $("researchSection").hidden = true;
  state.researchSnapshot = null;
  state.researchPartialKey = "";
  $("landing").hidden = true;
  loading(true);
  setMessage("");
  try {
    if (research) { await runResearch(context, token, controller); return; }
    const data = await requestJson(`/api/search?${buildParams(context)}`, { signal: controller.signal });
    if (token !== state.token) return;
    if (data.needSelection) { renderCirclePicker(data, context); return; }
    state.baseWarnings = [data.warning, data.searchedQuery && data.searchedQuery !== context.query ? `补充检索：${data.searchedQuery}` : ""].filter(Boolean);
    renderResults(data, context);
    saveRecent(context);
    warnings();
  } catch (error) {
    if (token !== state.token || error.name === "AbortError") return;
    $("landing").hidden = Boolean(state.data);
    setMessage(error.message || "这次搜索没有完成，请稍后重试。", true);
    if (research) {
      cancelResearchJob();
      stopPendingResearchPresentation(error.message || "补充分析未完成，来源已保留。");
      if (state.researchSnapshot && !["failed", "cancelled"].includes(state.researchSnapshot.status)) renderResearchProcess({ ...state.researchSnapshot, status: "failed", stageLabel: "本次分析未完成", error: error.message });
      if (state.data?.answer?.fallback) warnings();
      updateAiAvailability();
    }
  } finally {
    if (token === state.token) { loading(false); state.controller = null; }
  }
}

async function loadMoreResults() {
  if (state.moreLoading || !state.current || !state.data?.searchId || !resultCoverage(state.data).canLoadMore) return;
  const token = state.token;
  const context = { ...state.current };
  const searchId = state.data.searchId;
  const controller = new AbortController();
  state.moreController = controller;
  state.moreLoading = true;
  state.aiController?.abort();
  state.aiController = null;
  $("aiProgress").hidden = true;
  renderLoadMore(state.data);
  let failure = "";
  try {
    const data = await requestJson(`/api/search/more?${new URLSearchParams({ searchId })}`, { signal: controller.signal });
    if (token !== state.token || controller.signal.aborted) return;
    state.moreLoading = false;
    state.baseWarnings = [data.warning, data.searchedQuery && data.searchedQuery !== context.query ? `补充检索：${data.searchedQuery}` : ""].filter(Boolean);
    renderResults(data, context, { preserveView: true });
    warnings();
  } catch (error) {
    if (token !== state.token || controller.signal.aborted || error.name === "AbortError") return;
    failure = `加载失败：${error.message || "请稍后重试。"} 原有结果已保留。`;
  } finally {
    if (token === state.token && state.moreController === controller) {
      state.moreController = null;
      state.moreLoading = false;
      if (state.data) renderLoadMore(state.data, failure);
    }
  }
}

form.addEventListener("submit", (event) => { event.preventDefault(); runSearch(state.restoreContext || currentFields()); });
schoolInput.addEventListener("input", invalidateChangedInputs);
queryInput.addEventListener("input", invalidateChangedInputs);
queryInput.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault(); form.requestSubmit();
  }
});
typeSelect.addEventListener("change", invalidateChangedInputs);
window.addEventListener("popstate", () => {
  // Browsers also emit popstate for in-page anchors. Keep the current answer
  // when only the source hash changes; real query navigation still restores.
  if (`${location.pathname}${location.search}` !== state.locationKey) restoreUrl();
});

document.querySelectorAll("[data-word]").forEach((button) => {
  button.addEventListener("click", () => {
    invalidateInputs();
    queryInput.value = button.dataset.word || "";
    if (!schoolInput.value.trim()) { setMessage("先填写学校全称，就可以搜索同校线索了。"); schoolInput.focus(); return; }
    form.requestSubmit();
  });
});

$("loadMore").addEventListener("click", loadMoreResults);
$("clearRecent").addEventListener("click", () => { try { localStorage.removeItem(RECENT_KEY); } catch { /* Storage may be unavailable. */ } renderRecent(); });

$("demoButton").addEventListener("click", () => {
  if (!state.demo) state.realDraft = currentFields();
  invalidateInputs();
  setDemo(true);
  schoolInput.value = "示例大学";
  queryInput.value = "图书馆";
  typeSelect.value = "8";
  runSearch(currentFields());
});

$("exitDemo").addEventListener("click", () => {
  invalidateInputs();
  clearResults(true);
  setDemo(false);
  schoolInput.value = state.realDraft?.school || "";
  queryInput.value = state.realDraft?.query || "";
  typeSelect.value = state.realDraft?.type || "8";
  history.replaceState({}, "", location.pathname);
  state.locationKey = `${location.pathname}${location.search}`;
  setMessage("");
  schoolInput.focus();
});

[aiInput, keywordInput].forEach(input => input.addEventListener("change", () => {
  invalidateInputs();
  updateSearchMode();
}));
$("cancelResearch").addEventListener("click", () => {
  const snapshot = state.researchSnapshot;
  cancelRequests();
  stopPendingResearchPresentation("补充分析已停止，来源线索仍可查看。");
  if (snapshot) renderResearchProcess({ ...snapshot, status: "cancelled", stageLabel: "分析已停止" });
  setMessage("分析已停止，可修改问题后重新开始。");
});
$("retryResearch").addEventListener("click", () => void retryResearchAnalysis());

$("copyAnswer").addEventListener("click", async () => {
  if (!state.answer) return;
  const citedText = (point) => `${point.text || ""}${point.sourceIds?.length ? ` [${point.sourceIds.join(", ")}]` : ""}`;
  const comparisonText = (state.answer.comparisons || []).flatMap(comparison => [comparison.name, ...(comparison.dimensions || []).map(dimension => `  ${dimension.label}：${citedText(dimension)}`)]);
  const lead = state.answer.lead;
  const copyPoints = (state.answer.points || []).filter(point => !lead || point.text !== lead.text || JSON.stringify(point.sourceIds) !== JSON.stringify(lead.sourceIds));
  const gapLabel = "资料缺口";
  const text = [state.demo ? "【虚构示例，不代表任何学校规定】" : "", lead ? citedText(lead) : state.answer.summary, ...copyPoints.map((point, index) => `${index + 1}. ${citedText(point)}`), ...comparisonText, ...(state.answer.conflicts || []).map(conflict => `分歧：${citedText(conflict)}`), ...(state.answer.gaps || []).map(gap => `${gapLabel}：${gap}`), ...(state.answer.caveats || []), "", "来源：", ...state.sources.map((source) => `[${source.id}] ${source.title || source.author || "来源"}${safeUrl(source.url) ? ` ${safeUrl(source.url)}` : ""}`)].filter((part) => part !== undefined).join("\n");
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const textarea = node("textarea");
      textarea.value = text;
      textarea.style.cssText = "position:fixed;opacity:0;pointer-events:none";
      document.body.append(textarea);
      textarea.select();
      const copied = document.execCommand("copy");
      textarea.remove();
      if (!copied) throw new Error("copy unavailable");
    }
    $("copyAnswer").textContent = "已复制 ✓";
    setTimeout(() => { $("copyAnswer").textContent = "复制答案"; }, 1800);
  } catch { $("copyAnswer").textContent = "可选中文字复制"; }
});

const dialog = $("settingsDialog");
async function openSettings(wantAi = false, informationOnly = false) {
  if (!state.config) await loadConfig();
  const showAi = wantAi && !informationOnly;
  $("aiSettingsSection").hidden = !showAi;
  $("settings-title").textContent = showAi ? "AI 服务配置" : "使用帮助";
  if (!dialog.open) dialog.showModal();
  if (!showAi || !state.config?.ai?.localSettings) return;
  if (!aiSettings.loaded && !aiSettings.loading) void loadAiSettings();
}
function toggleSearchHelp() {
  const panel = $("searchHelpSection");
  panel.hidden = !panel.hidden;
  $("settingsButton").setAttribute("aria-expanded", String(!panel.hidden));
  if (!panel.hidden) panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}
$("settingsButton").addEventListener("click", toggleSearchHelp);
$("footerSettings").addEventListener("click", toggleSearchHelp);
$("configureAi").addEventListener("click", () => void openAiSetup());
$("setupAiAction").addEventListener("click", () => void openAiSetup());
[$("closeSettings"), $("settingsDone")].forEach((button) => button.addEventListener("click", () => { dialog.close(); queryInput.focus(); }));
dialog.addEventListener("click", (event) => { if (event.target === dialog) { const rect = dialog.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close(); } });

function settingsStatus(text = "", error = false) {
  $("aiSettingsStatus").textContent = text;
  $("aiSettingsStatus").classList.toggle("error", error);
}

function sameAiDestination() {
  return Boolean(aiSettings.baseline && $("aiProvider").value === aiSettings.baseline.provider && $("aiEndpoint").value.trim() === (aiSettings.baseline.endpoint || "").trim());
}

function updateAiSettingsFields() {
  const provider = $("aiProvider").value;
  const enabled = provider !== "off";
  const sameDestination = sameAiDestination();
  const savedKey = sameDestination && aiSettings.baseline?.hasApiKey;
  $("aiServiceFields").hidden = !enabled;
  $("aiServiceFields").querySelectorAll("input, button").forEach((input) => { input.disabled = !enabled; });
  $("aiEndpoint").required = enabled;
  $("aiModel").required = enabled;
  $("testAiSettings").hidden = !enabled;
  $("aiClearKeyLabel").hidden = !savedKey;
  $("aiApiKey").disabled = !enabled || Boolean(savedKey && $("aiClearKey").checked);
  $("aiApiKey").placeholder = savedKey ? "已保存，留空保留；填写可替换" : "填写服务密钥（无密钥可留空）";
  $("aiProviderHint").textContent = provider === "groq" ? "填写完整接口地址。Groq 需申请密钥，免费额度受服务方限制。" : provider === "ollama" ? "填写完整 /api/chat 地址，并先在 Ollama 中安装所选模型。" : "填写完整的 OpenAI 兼容接口地址，通常以 /chat/completions 结尾。";
  const destinationChanged = Boolean(aiSettings.baseline && !sameDestination && (aiSettings.baseline.hasApiKey || aiSettings.baseline.headers?.some(header => header.hasValue)));
  $("aiCredentialsNote").textContent = destinationChanged ? "服务或地址已更改：原有密钥和请求头值不会沿用，请重新填写。" : "密钥与请求头保存在本地服务端，已保存的值不会返回浏览器。";
  const rows = [...$("aiHeaderRows").children];
  $("aiHeaderCount").textContent = rows.length ? `（${rows.length}）` : "";
  $("addAiHeader").disabled = !enabled || rows.length >= 20;
  rows.forEach((row) => {
    const nameInput = row.querySelector(".ai-header-name");
    const valueInput = row.querySelector(".ai-header-value");
    const canKeep = sameDestination && row.dataset.saved === "true" && nameInput.value.trim().toLowerCase() === row.dataset.originalName?.toLowerCase();
    valueInput.placeholder = canKeep ? "已保存，留空保留" : "请求头值";
  });
}

function addAiHeader(header = {}) {
  if ($("aiHeaderRows").children.length >= 20) return;
  const row = node("div", "ai-header-row");
  row.dataset.saved = String(Boolean(header.hasValue));
  row.dataset.originalName = header.name || "";
  const nameLabel = node("label", "field");
  nameLabel.append(node("span", "sr-only", "请求头名称"));
  const nameInput = node("input", "ai-header-name");
  Object.assign(nameInput, { type: "text", value: header.name || "", placeholder: "名称，如 X-API-Key", maxLength: 128, autocomplete: "off", spellcheck: false });
  nameLabel.append(nameInput);
  const valueLabel = node("label", "field");
  valueLabel.append(node("span", "sr-only", "请求头值"));
  const valueInput = node("input", "ai-header-value");
  Object.assign(valueInput, { type: "password", placeholder: "请求头值", maxLength: 4096, autocomplete: "new-password", spellcheck: false });
  valueLabel.append(valueInput);
  const remove = node("button", "remove-header", "删除");
  remove.type = "button";
  remove.setAttribute("aria-label", "删除此请求头");
  remove.addEventListener("click", () => { row.remove(); updateAiSettingsFields(); });
  nameInput.addEventListener("input", updateAiSettingsFields);
  row.append(nameLabel, valueLabel, remove);
  $("aiHeaderRows").append(row);
  updateAiSettingsFields();
}

function populateAiSettings(config) {
  aiSettings.baseline = config;
  aiSettings.loaded = true;
  applyManagedSettings(config.managed);
  $("aiProvider").value = Object.hasOwn(AI_DEFAULTS, config.provider) ? config.provider : "off";
  $("aiEndpoint").value = config.endpoint || "";
  $("aiModel").value = config.model || "";
  $("aiTimeout").value = String(Math.round((config.timeoutMs || 25000) / 1000));
  $("aiApiKey").value = "";
  $("aiClearKey").checked = false;
  $("aiHeaderRows").replaceChildren();
  for (const header of Array.isArray(config.headers) ? config.headers : []) addAiHeader(header);
  $("aiHeadersDetails").open = Boolean(config.headers?.length);
  updateAiSettingsFields();
}

async function loadAiSettings() {
  if (aiSettings.busy || aiSettings.loading) return;
  const requestId = ++aiSettings.requestId;
  aiSettings.loading = true;
  $("aiSettingsFields").disabled = true;
  $("retryAiSettings").hidden = true;
  settingsStatus("正在读取配置…");
  try {
    const config = await requestJson("/api/ai/config", {}, 10000);
    if (requestId !== aiSettings.requestId) return;
    populateAiSettings(config);
    settingsStatus("");
  } catch (error) {
    if (requestId !== aiSettings.requestId) return;
    settingsStatus(`读取失败：${error.message || "请稍后重试。"}`, true);
    $("retryAiSettings").hidden = false;
  } finally {
    if (requestId === aiSettings.requestId) {
      aiSettings.loading = false;
      $("aiSettingsFields").disabled = !aiSettings.loaded || Boolean(aiSettings.baseline?.managed);
    }
  }
}

function aiSettingsDraft() {
  const provider = $("aiProvider").value;
  if (provider === "off") return { provider: "off", clearApiKey: true, headers: [] };
  const endpoint = $("aiEndpoint").value.trim();
  let url;
  try { url = new URL(endpoint); } catch { throw new Error("请填写完整的 HTTP 或 HTTPS 接口地址。"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("接口地址需使用 HTTP 或 HTTPS，认证信息请填写在密钥或请求头中。");
  const model = $("aiModel").value.trim();
  if (!model) throw new Error("请填写模型名称。");
  const timeout = Number($("aiTimeout").value);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 180) throw new Error("超时请填写 1 至 180 秒之间的整数。");
  const canKeep = sameAiDestination();
  const headers = [];
  const names = new Set();
  for (const row of $("aiHeaderRows").children) {
    const name = row.querySelector(".ai-header-name").value.trim();
    const value = row.querySelector(".ai-header-value").value;
    if (!name && !value) continue;
    if (!name || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new Error("请求头名称只能包含英文字母、数字和合法符号。");
    const normalizedName = name.toLowerCase();
    if (names.has(normalizedName)) throw new Error(`请求头 ${name} 重复，请合并后再试。`);
    names.add(normalizedName);
    if (value.trim()) headers.push({ name, value });
    else if (canKeep && row.dataset.saved === "true" && normalizedName === row.dataset.originalName?.toLowerCase()) headers.push({ name, keep: true });
    else throw new Error(`请重新填写请求头 ${name} 的值，或删除该行。`);
  }
  const draft = { provider, endpoint, model, timeoutMs: timeout * 1000, headers };
  const apiKey = $("aiApiKey").value.trim();
  const clearKey = canKeep && $("aiClearKey").checked;
  if (clearKey || (!canKeep && !apiKey)) draft.clearApiKey = true;
  if (apiKey && !clearKey) draft.apiKey = apiKey;
  return draft;
}

function stopCurrentAi() {
  $("aiConsent").checked = false;
  if (state.researchJobId || (state.controller && aiInput.checked && !state.demo)) {
    const snapshot = state.researchSnapshot;
    cancelRequests();
    stopPendingResearchPresentation("AI 配置已更新，补充分析已停止。来源线索仍可查看。");
    if (snapshot) renderResearchProcess({ ...snapshot, status: "cancelled", stageLabel: "AI 配置已更新，请重新分析" });
  }
  state.aiController?.abort();
  state.aiController = null;
  $("aiProgress").hidden = true;
  if (state.data) { renderAnswer(state.data.answer); renderAssessment(state.data.evidence?.assessment); warnings(); }
}

async function submitAiSettings(test = false) {
  if (!state.config?.ai?.localSettings || aiSettings.baseline?.managed) return;
  if (aiSettings.busy || !aiSettings.loaded) return;
  if (!$("aiSettingsForm").reportValidity()) return;
  let draft;
  try { draft = aiSettingsDraft(); } catch (error) { settingsStatus(error.message, true); return; }
  aiSettings.busy = true;
  const settingsRequestId = ++aiSettings.requestId;
  $("aiSettingsFields").disabled = true;
  $("aiSettingsForm").setAttribute("aria-busy", "true");
  $(test ? "testAiSettings" : "saveAiSettings").textContent = test ? "测试中…" : "保存中…";
  settingsStatus(test ? "正在测试连接…" : "正在保存配置…");
  try {
    const result = await requestJson(test ? "/api/ai/test" : "/api/ai/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(draft) }, test ? draft.timeoutMs + 10000 : 15000);
    if (settingsRequestId !== aiSettings.requestId) return;
    if (test) {
      if (result.ok === false) throw new Error(result.error || result.message || "连接失败，请检查配置。");
      settingsStatus(`连接成功${result.latencyMs != null ? ` · ${formatCount(result.latencyMs)} 毫秒` : ""}${result.model ? ` · ${result.model}` : ""}。测试不会保存配置。`);
    } else {
      populateAiSettings(result);
      stopCurrentAi();
      // Ignore any older public-config response still in flight.
      configRequestId += 1;
      state.config = { ...state.config, ai: { ...state.config?.ai, ...result } };
      applyPublicConfig(state.config);
      await loadConfig();
      if (settingsRequestId !== aiSettings.requestId) return;
      settingsStatus(result.provider === "off" ? "已保存，AI 服务已关闭。可手动选择关键词搜索。" : "配置已保存并立即生效。选择‘AI 检索与分析’，即可开始分析。");
    }
  } catch (error) {
    if (settingsRequestId !== aiSettings.requestId) return;
    settingsStatus(`${test ? "测试" : "保存"}失败：${error.message || "请稍后重试。"}`, true);
  } finally {
    if (settingsRequestId === aiSettings.requestId) {
    aiSettings.busy = false;
    $("aiSettingsFields").disabled = Boolean(state.config?.ai?.managed || aiSettings.baseline?.managed);
    $("aiSettingsForm").setAttribute("aria-busy", "false");
    $("saveAiSettings").textContent = "保存配置";
    $("testAiSettings").textContent = "测试连接";
    updateAiSettingsFields();
    }
  }
}

$("aiSettingsForm").addEventListener("submit", (event) => { event.preventDefault(); void submitAiSettings(); });
$("testAiSettings").addEventListener("click", () => void submitAiSettings(true));
$("retryAiSettings").addEventListener("click", () => void loadAiSettings());
$("addAiHeader").addEventListener("click", () => { addAiHeader(); $("aiHeaderRows").lastElementChild?.querySelector("input")?.focus(); });
$("aiProvider").addEventListener("change", () => {
  const defaults = AI_DEFAULTS[$("aiProvider").value] || AI_DEFAULTS.off;
  $("aiEndpoint").value = defaults.endpoint;
  $("aiModel").value = defaults.model;
  $("aiApiKey").value = "";
  $("aiClearKey").checked = false;
  for (const row of $("aiHeaderRows").children) row.querySelector(".ai-header-value").value = "";
  settingsStatus("");
  updateAiSettingsFields();
});
$("aiEndpoint").addEventListener("input", updateAiSettingsFields);
$("aiClearKey").addEventListener("change", () => { if ($("aiClearKey").checked) $("aiApiKey").value = ""; updateAiSettingsFields(); });

function applyPublicConfig(config) {
  aiInput.disabled = false;
  $("sourceSetupNotice").hidden = !config.upstream?.setupRequired;
  $("configureAi").hidden = false;
  $("environmentStatus").textContent = config.upstream?.setupRequired ? "搜索源待配置" : config.deployment?.production ? "校园搜索" : "本地运行";
  $("environmentStatus").hidden = false;
  applyManagedSettings(!config.ai?.localSettings);
  $("aiStatus").textContent = config.ai?.enabled ? (config.ai?.localSettings ? "AI 已配置 · 设置" : "AI 已启用 · 服务信息") : config.ai?.localSettings ? "配置 AI 服务" : "AI 尚未启用";
  $("configDescription").textContent = config.ai?.enabled ? `${config.ai.label || config.ai.provider}${config.ai.model ? ` · ${config.ai.model}` : ""}` : config.ai?.localSettings ? "可选：配置自己的模型，启用问题理解、多路检索与分析。模糊搜索无需 AI。" : "部署者尚未启用 AI，当前可使用模糊搜索。";
  $("aiUsageDescription").textContent = `${config.ai?.localSettings ? "本机配置保存后立即生效。" : "AI 服务由部署者在服务端配置。"}AI 会规划检索词，先查找范围较小的相关资料，再根据来源分析。问题和相关内容会发送至所配置的服务；请勿输入个人敏感信息。上游模型可能收取调用费用。`;
  $("aiPrivacy").textContent = config.ai?.provider === "ollama" ? "问题和相关材料会发送至配置的 Ollama 地址（默认本机）。" : "问题和相关材料会发送至配置的 AI 服务，请勿输入个人敏感信息。";
  $("knowledgeDescription").textContent = `当前本地知识库包含 ${formatCount(config.knowledge?.count)} 条记录。`;
  $("demoButton").hidden = config.demoAvailable === false;
  updateSearchMode();
}

function applyManagedSettings(managed = false) {
  $("aiManagedNote").hidden = !managed;
  $("aiSettingsForm").hidden = Boolean(managed);
  $("aiSettingsFields").disabled = Boolean(managed) || aiSettings.loading || !aiSettings.loaded;
  if (managed) {
    $("retryAiSettings").hidden = true;
    settingsStatus("");
  }
}

async function loadConfig() {
  const requestId = ++configRequestId;
  try {
    const config = await requestJson("/api/config", {}, 7000);
    if (requestId !== configRequestId) return;
    state.config = config;
    applyPublicConfig(config);
  } catch {
    if (requestId !== configRequestId) return;
    aiInput.disabled = false;
    $("aiStatus").textContent = "配置未读取";
    $("configDescription").textContent = "暂时无法读取服务配置，请检查服务连接后重试。";
  }
}


$("retrySearch").addEventListener("click", () => form.requestSubmit());
$("searchWithoutAi").addEventListener("click", () => {
  keywordInput.checked = true; aiInput.checked = false; updateSearchMode();
  void runSearch({ ...currentFields(), mode: "keyword" });
});
$("cancelSearch").addEventListener("click", () => {
  cancelRequests(); stopPendingResearchPresentation("分析已停止，原有来源仍可查看。");
  if (state.researchSnapshot) renderResearchProcess({ ...state.researchSnapshot, status: "cancelled", stageLabel: "已停止" });
  setMessage("已停止搜索，可以修改问题后重试。");
});
$("helpConfigureAi").addEventListener("click", () => void openAiSetup());
$("sourceDemoButton").addEventListener("click", () => $("demoButton").click());
$("changeCircle").addEventListener("click", () => {
  state.schoolSelection = null;
  if (state.current) { state.current.circleId = ""; state.current.circleName = ""; }
  state.restoreContext = null;
  try { localStorage.removeItem("campus-search:school:v1"); } catch { /* Storage is optional. */ }
  void runSearch({ ...currentFields(), circleId: "", circleName: "" });
});

restoreUrl();
renderRecent();
void loadConfig();
