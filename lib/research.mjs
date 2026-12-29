import { planAiResearch, analyzeAiResearch, researchAnalysisLimits } from "./ai.mjs";
import { buildResearchEvidence, buildRankedSourceAnswer } from "./answer-engine.mjs";
import { planFuzzyQueries, queryScopeAnchors } from "./query.mjs";

export const RESEARCH_LIMITS = Object.freeze({ queries: 6, initialPagesPerQuery: 2, pagesPerQuery: 4, requests: 12, items: 240, analysisSources: 16, planningMs: 30000, durationMs: 300000 });

function retrievalDirections(plan, query, fuzzyPlan) {
  // A short question can match the platform directly even when a planner would
  // reject it as a keyword. Keep that real lookup alongside the AI directions.
  const original = typeof query === "string" ? query.trim().replace(/\s+/gu, " ") : "";
  const originalDirection = original.length >= 2 && original.length <= 40 && !/[\u0000-\u001f\u007f]/u.test(original)
    ? { query: original, purpose: "原问题直接检索，补充主题词可能遗漏的内容", source: "original" }
    : null;
  const clean = (directions, source) => (Array.isArray(directions) ? directions : []).slice(0, 24).flatMap(direction => {
    if (typeof direction?.query !== "string" || /[\u0000-\u001f\u007f]/u.test(direction.query)) return [];
    const term = direction.query.trim().replace(/\s+/gu, " ");
    if (term.length < 2 || term.length > 40) return [];
    return [{ query: term, purpose: typeof direction.purpose === "string" ? direction.purpose.trim().slice(0, 100) : "补充相关信息", source, ...(source === "fuzzy" ? { kind: direction.kind } : {}) }];
  });
  const aiDirections = clean(plan?.queries, "ai");
  // A failed AI plan is still a failed planning stage. Offline expansion here
  // supplements a real plan; it must not silently claim AI understood a query.
  if (!aiDirections.length) return [];
  const offline = clean(fuzzyPlan?.queries, "fuzzy").filter(direction => ["topic", "alias", "intent"].includes(direction.kind));
  // The retained AI directions already supply entity coverage. Use the scarce
  // supplemental slots for answer wording before another broad entity alias.
  const kindPriority = { intent: 0, topic: 1, alias: 2 };
  offline.sort((a, b) => kindPriority[a.kind] - kindPriority[b.kind]);
  const selected = [];
  const seen = new Set();
  function add(direction) {
    if (!direction || selected.length >= RESEARCH_LIMITS.queries) return false;
    // Fold only harmless presentation differences. Substrings, similar course
    // names, campus names and short intent words must not be merged by guess.
    const key = direction.query.normalize("NFKC").trim().replace(/\s+/gu, " ").replace(/[?？!！。]+$/gu, "").toLocaleLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    selected.push(direction);
    return true;
  }
  add(originalDirection);
  let aiIndex = 0, aiCount = 0;
  while (aiIndex < aiDirections.length && aiCount < 3) {
    if (add(aiDirections[aiIndex++])) aiCount++;
  }
  let fuzzyCount = 0;
  for (const direction of offline) {
    if (fuzzyCount >= 2) break;
    if (add(direction)) fuzzyCount++;
  }
  for (; aiIndex < aiDirections.length; aiIndex++) add(aiDirections[aiIndex]);
  return selected;
}

function identity(item) {
  return item.feedId ? `${item.feedId}:${item.commentId || ""}` : JSON.stringify([item.url, item.author, item.content]);
}

function mergedItems(results) {
  const unique = new Map();
  for (const entry of results) {
    if (!entry) continue;
    for (const item of entry.items) {
      const key = identity(item);
      if (!unique.has(key)) unique.set(key, { ...item, matchedQueries: [] });
      const queries = unique.get(key).matchedQueries;
      if (!queries.includes(entry.query)) queries.push(entry.query);
    }
  }
  return [...unique.values()].slice(0, RESEARCH_LIMITS.items);
}

function interruptible(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const cancel = () => { const error = new Error("已取消本次检索"); error.name = "AbortError"; reject(error); };
    if (signal.aborted) { Promise.resolve(promise).catch(() => {}); cancel(); return; }
    signal.addEventListener("abort", cancel, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

/** Bounded AI planning -> multi-query retrieval -> source-grounded analysis. */
export async function runResearch({ config, query, school, circle, knowledge = [], searchType = "8", search, update = () => {}, check = () => {}, planner = planAiResearch, fuzzyPlanner = planFuzzyQueries, analyzer = analyzeAiResearch, evidenceBuilder = buildResearchEvidence }) {
  const deadline = Date.now() + RESEARCH_LIMITS.durationMs;
  function checkpoint() {
    check();
    if (config.signal?.aborted) { const error = new Error("已取消本次检索"); error.name = "AbortError"; throw error; }
    if (Date.now() >= deadline) throw new Error("本次 AI 检索已超时，请稍后重试或缩小问题范围");
  }
  function stageConfig(planning = false) {
    checkpoint();
    return { ...config, timeoutMs: Math.min(config.timeoutMs, planning ? RESEARCH_LIMITS.planningMs : RESEARCH_LIMITS.durationMs, Math.max(1, deadline - Date.now())) };
  }
  update({ status: "planning", stageLabel: "理解问题，制定检索计划", plan: null, searches: [], progress: { completedQueries: 0, totalQueries: 0, loadedCount: 0 } });
  const planned = await interruptible(planner(stageConfig(true), { query, school, circleName: circle.name }), config.signal);
  checkpoint();
  const fuzzyPlan = fuzzyPlanner(query, { limit: 4 });
  const directions = retrievalDirections(planned, query, fuzzyPlan);
  if (!directions.length) throw new Error("AI 没有生成可执行的检索计划，请重试");
  const fuzzyDirectionCount = directions.filter(direction => direction.source === "fuzzy").length;
  const plan = { ...planned, strategy: fuzzyDirectionCount ? "ai-fuzzy" : "ai", queries: directions };
  const anchors = queryScopeAnchors(query);
  const scopeRank = term => term.normalize("NFKC").replace(/[?？!！。\s]+/gu, "").toLowerCase() === query.normalize("NFKC").replace(/[?？!！。\s]+/gu, "").toLowerCase() ? 0
    : anchors.some(anchor => anchor.terms.some(value => term.normalize("NFKC").includes(value))) ? 1 : 2;
  const results = directions.map(({ query: term, purpose }) => ({ query: term, purpose, ...(anchors.length ? { scopeRank: scopeRank(term) } : {}), pages: 0, loadedCount: 0, totalCount: null, hasMore: false, items: [], state: "pending" }));
  let completedQueries = 0;
  let requestCount = 0;
  let supplementing = false;
  const stalled = new Set();
  function publish() {
    checkpoint();
    update({
      status: "searching", stageLabel: `${supplementing ? "正在补充检索" : "正在检索相关信息"} ${completedQueries}/${directions.length}`, plan,
      searches: results.map(({ items, ...entry }) => entry),
      progress: { completedQueries, totalQueries: directions.length, loadedCount: mergedItems(results).length, requestCount, requestLimit: RESEARCH_LIMITS.requests },
    });
  }
  async function fetchPage(entry) {
    checkpoint();
    if (requestCount >= RESEARCH_LIMITS.requests) return false;
    requestCount++;
    try {
      const result = await interruptible(search(circle.circleId, entry.query, entry.pages + 1, searchType), config.signal);
      checkpoint();
      const incoming = (Array.isArray(result.items) ? result.items : []).slice(0, 20);
      const known = new Set(entry.items.map(identity));
      if (!incoming.some(item => !known.has(identity(item)))) stalled.add(entry);
      entry.items.push(...incoming);
      entry.pages++;
      entry.loadedCount = entry.items.length;
      entry.totalCount = result.pageInfo?.totalCount ?? entry.totalCount;
      entry.hasMore = Boolean(result.pageInfo?.hasMore);
      publish();
      return true;
    } catch (error) {
      checkpoint();
      entry.error = entry.items.length ? "部分页面暂不可用，已保留获取到的内容" : "此方向检索暂不可用";
      return false;
    }
  }
  function canContinue(entry) {
    return entry.hasMore && !entry.error && !stalled.has(entry) && entry.pages < RESEARCH_LIMITS.pagesPerQuery;
  }
  publish();
  if (anchors.length) {
    async function readOne(entry) {
      if (entry.state !== "pending") completedQueries--;
      entry.state = "loading";
      publish();
      await fetchPage(entry);
      entry.state = entry.error ? "partial" : "complete";
      completedQueries++;
      publish();
    }
    async function peek(entries) {
      let next = 0;
      async function peekWorker() {
        while (next < entries.length && requestCount < RESEARCH_LIMITS.requests) await readOne(entries[next++]);
      }
      await Promise.all([peekWorker(), peekWorker()]);
    }
    async function deepen(entries) {
      supplementing = true;
      while (requestCount < RESEARCH_LIMITS.requests) {
        const live = entries.filter(canContinue).sort((a, b) => (Number.isFinite(a.totalCount) ? a.totalCount : Infinity) - (Number.isFinite(b.totalCount) ? b.totalCount : Infinity) || a.scopeRank - b.scopeRank);
        if (!live.length) break;
        // Fully read a small, explicitly relevant result set before a broader
        // direction can consume another page from the shared twelve requests.
        await readOne(live[0]);
      }
    }
    const narrow = results.filter(entry => entry.scopeRank < 2), broad = results.filter(entry => entry.scopeRank === 2);
    await peek(narrow);
    await deepen(narrow);
    const scopedEvidence = evidenceBuilder({ query, school, items: mergedItems(narrow), knowledge, relatedQueries: narrow.map(entry => entry.query), retrievalDirections: narrow, maxSources: 120 });
    const directRecords = scopedEvidence.sources.flatMap(source => source.statements?.length ? source.statements : [source]).filter(record => record.directAnswer || record.answerRelevance === "direct");
    const directText = directRecords.map(record => record.text || "").join("\n");
    const needsThreshold = /多少|几个|几分|及格|评分/u.test(query) && !/及格|合格|满分|评分|标准/u.test(directText);
    const needsEquipment = /器材|器械|什么样/u.test(query) && !/器材|器械|杠铃|健身房|瑜伽垫|仰卧板|斜板/u.test(directText);
    const needsDifficulty = /难不难|难吗|难度|好过/u.test(query) && !/不难|难度|简单|轻松|容易|好过|很难/u.test(directText);
    const enough = directRecords.length > 0 && !needsThreshold && !needsEquipment && !needsDifficulty;
    if (!enough && requestCount < RESEARCH_LIMITS.requests) {
      await peek(broad);
      await deepen(broad);
    }
    for (const entry of results.filter(entry => entry.state === "pending")) {
      entry.state = "skipped";
      entry.skipReason = enough ? "具体对象方向已有可回答资料，未扩展到宽泛类别" : "优先读取具体对象，已达到本轮请求预算";
      completedQueries++;
    }
    publish();
  } else {
    let nextIndex = 0;
    async function worker() {
      while (nextIndex < directions.length) {
        checkpoint();
        const index = nextIndex++;
        const entry = results[index];
        entry.state = "loading";
        publish();
        for (let page = 1; page <= RESEARCH_LIMITS.initialPagesPerQuery; page++) {
          if (!await fetchPage(entry) || !canContinue(entry)) break;
        }
        entry.state = entry.error ? "partial" : "complete";
        completedQueries++;
        publish();
      }
    }
    await Promise.all([worker(), worker()]);
    // Without a specific named object, share the remaining pages fairly.
    supplementing = true;
    while (requestCount < RESEARCH_LIMITS.requests) {
      checkpoint();
      const candidates = results.filter(canContinue);
      if (!candidates.length) break;
      let nextSupplemental = 0;
      async function supplementWorker() {
        while (nextSupplemental < candidates.length && requestCount < RESEARCH_LIMITS.requests) {
          const entry = candidates[nextSupplemental++];
          entry.state = "loading";
          completedQueries--;
          publish();
          await fetchPage(entry);
          entry.state = entry.error ? "partial" : "complete";
          completedQueries++;
          publish();
        }
      }
      await Promise.all([supplementWorker(), supplementWorker()]);
    }
  }
  checkpoint();
  const items = mergedItems(results);
  const searches = results.map(({ items, ...entry }) => entry);
  const evidence = evidenceBuilder({ query, school, items, knowledge, relatedQueries: directions.map(direction => direction.query), retrievalDirections: searches, maxSources: 120 });
  if (!items.length && !evidence.sources.length && results.every(entry => entry.error)) throw new Error("各检索方向暂时都未能获取资料，请稍后重试");
  const notes = ["检索限于所选学校的社区与本地资料，不包含全网或学校官网的自动抓取。", "仅取得平台搜索返回的主帖和评论片段，未展开所有主帖回复；没有读到回复不代表帖内没有答案。"];
  if (fuzzyDirectionCount) notes.push(`检索计划结合 AI 方向与 ${fuzzyDirectionCount} 个本地分词或近义表达方向，实际命中仍需结合原文判断。`);
  if (anchors.length) notes.push("先探查原问题和明确对象方向，再优先读完其中结果较少的方向；对象资料不足时才补充宽类别，所有证据仍须匹配原问题对象。");
  const analysisLimit = researchAnalysisLimits(query).sourceLimit;
  let limited = searches.some(entry => entry.hasMore) || searches.some(entry => entry.error) || evidence.sources.length > analysisLimit || Boolean(evidence.coverage?.limited);
  if (searches.some(entry => entry.hasMore)) notes.push(`本次共发起 ${requestCount} 次页面请求，每个方向最多读取 ${RESEARCH_LIMITS.pagesPerQuery} 页、总共最多 ${RESEARCH_LIMITS.requests} 次请求，仍有未读取内容；未将不同关键词的命中数相加。`);
  if (searches.some(entry => entry.error)) notes.push("部分检索方向或页面失败，分析基于已获取的资料。");
  const resultFor = answer => ({
    circle, query, page: 1, searchType, items,
    pageInfo: { hasMore: false, totalCount: null, pageIndex: 1 }, tabs: [], evidence, answer,
    demo: false, warning: searches.some(entry => entry.error) ? "部分方向检索失败，详情见检索过程。" : "",
    coverage: { totalCount: null, loadedCount: items.length, pageCount: searches.reduce((sum, entry) => sum + entry.pages, 0), currentPage: 1, windowStartPage: 1, canLoadMore: false, answerSourceCount: evidence.sources.length },
    research: { plan, searches, uniqueItemCount: items.length, fetchedCount: searches.reduce((sum, entry) => sum + entry.loadedCount, 0), requestCount, requestLimit: RESEARCH_LIMITS.requests, sourceCount: evidence.sources.length, analysisSourceCount: answer.fallback ? 0 : answer.sourceCount || 0, rankedSourceCount: answer.fallback ? answer.sourceCount || 0 : 0, sourceLimit: answer.fallback ? analysisLimit : answer.sourceLimit || analysisLimit, limited: limited || Boolean(answer.wasTruncated) || answer.analysisStatus === "failed", notes, analysisStatus: answer.analysisStatus || "completed" },
  });
  const rankedAnswer = buildRankedSourceAnswer(evidence);
  const sourceAnswer = (analysisStatus, analysisError = "") => ({
    ...rankedAnswer, mode: "research", fallback: true, answerOrigin: "ranked-sources", analysisStatus,
    ...(analysisError ? { analysisError } : {}),
    caveats: [...new Set([analysisStatus === "pending" ? "以下为按证据条件排序的来源摘录；AI 综合分析仍在进行。" : "AI 综合分析尚未完成，已保留来源摘录，可重试分析。", ...(rankedAnswer.caveats || [])])],
  });
  update({ status: "analyzing", stageLabel: rankedAnswer.lead ? "已取得来源答案，AI 正在综合分析" : "已取得相关来源，AI 正在整理资料", plan, searches, result: resultFor(sourceAnswer("pending")), progress: { completedQueries, totalQueries: directions.length, loadedCount: items.length, requestCount, requestLimit: RESEARCH_LIMITS.requests } });
  try {
    const answer = await interruptible(analyzer(stageConfig(), { query, school, evidence, plan, searches }), config.signal);
    checkpoint();
    return resultFor(answer);
  } catch (error) {
    check();
    if (config.signal?.aborted) throw error;
    error.partialResult = resultFor(sourceAnswer("failed", error.message || "AI 分析暂不可用，请稍后重试。"));
    throw error;
  }
}
