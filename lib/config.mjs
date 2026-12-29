import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

// Deliberately small dotenv reader: no interpolation, execution, or dependencies.
export function loadEnv(directory) {
  const filename = path.join(directory, ".env");
  if (!fs.existsSync(filename)) return;
  for (const line of fs.readFileSync(filename, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || Object.hasOwn(process.env, match[1])) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else value = value.replace(/\s+#.*$/, "").trim();
    process.env[match[1]] = value;
  }
}

const DEFAULTS = {
  off: { endpoint: "", model: "", label: "本地证据摘录" },
  groq: { endpoint: "https://api.groq.com/openai/v1/chat/completions", model: "openai/gpt-oss-20b", label: "Groq · 免费额度受限" },
  ollama: { endpoint: "http://127.0.0.1:11434/api/chat", model: "qwen2.5:3b", label: "Ollama · 本机模型" },
  custom: { endpoint: "", model: "", label: "自定义 AI 服务" },
};
const FORBIDDEN_HEADERS = new Set(["host", "connection", "keep-alive", "content-length", "transfer-encoding", "upgrade", "expect", "trailer", "te", "proxy-connection"]);
export const MAX_AI_TIMEOUT_MS = 180_000;

function invalid(message) { const error = new Error(message); error.status = 400; throw error; }

function endpointUrl(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\u0000-\u0020\u007f\\]/u.test(value)) invalid("请填写有效的 HTTP(S) 完整接口地址");
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash) invalid("接口地址必须使用 HTTP(S)，且不能包含账号、密码或片段");
    return url.href;
  } catch { invalid("请填写有效的 HTTP(S) 完整接口地址"); }
}

function completeConfig(provider, endpoint, model, apiKey, headers, timeoutMs) {
  const enabled = provider !== "off" && (provider !== "groq" || Boolean(apiKey || headers.some(header => header.name.toLowerCase() === "authorization" && header.value)));
  return { provider, enabled, endpoint, model, apiKey, headers, timeoutMs, label: DEFAULTS[provider].label };
}

export function getAiConfig(env = process.env) {
  const provider = (env.AI_PROVIDER || "off").toLowerCase().trim();
  const timeoutMs = Math.min(MAX_AI_TIMEOUT_MS, Math.max(1000, Number(env.AI_TIMEOUT_MS) || 25_000));
  let endpoint = env.AI_ENDPOINT || DEFAULTS[provider]?.endpoint || "";
  if (provider === "ollama" && !env.AI_ENDPOINT) {
    const base = new URL(env.OLLAMA_BASE_URL || "http://127.0.0.1:11434");
    if (!["http:", "https:"].includes(base.protocol)) throw new Error("OLLAMA_BASE_URL 必须是 HTTP(S) 地址");
    endpoint = new URL("/api/chat", base).href;
  }
  let headers = [];
  if (env.AI_HEADERS_JSON?.trim()) {
    try {
      const parsed = JSON.parse(env.AI_HEADERS_JSON);
      if (Array.isArray(parsed)) headers = parsed;
      else if (parsed && typeof parsed === "object") headers = Object.entries(parsed).map(([name, value]) => ({ name, value }));
      else invalid("AI_HEADERS_JSON 必须是请求头对象或数组");
    } catch { invalid("AI_HEADERS_JSON 必须是有效的请求头 JSON 对象或数组"); }
  }
  const config = normalizeAiSettings({
    provider, endpoint, model: env.AI_MODEL || DEFAULTS[provider]?.model || "", timeoutMs,
    apiKey: env.AI_API_KEY || (provider === "groq" ? env.GROQ_API_KEY : "") || "", headers,
  }, null, { allowDisabled: true });
  return { ...config, managed: env.APP_ENV === "production" || String(env.AI_CONFIG_MANAGED || "").trim().toLowerCase() === "true" };
}

export function publicAiConfig(config) {
  const { provider, enabled, model, label } = config;
  return { provider, enabled, model, label, managed: Boolean(config.managed) };
}

// Editing metadata contains flags instead of stored credential values.
export function editableAiConfig(config) {
  return {
    ...publicAiConfig(config), endpoint: config.endpoint || "", timeoutMs: config.timeoutMs,
    hasApiKey: Boolean(config.apiKey),
    headers: (config.headers || []).map(({ name, value }) => ({ name, hasValue: Boolean(value) })),
  };
}

export function normalizeAiSettings(input, current = getAiConfig({}), { allowDisabled = false } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("AI 配置必须是 JSON 对象");
  const provider = input.provider;
  if (!Object.hasOwn(DEFAULTS, provider)) invalid("请选择支持的 AI 服务");
  const timeoutMs = input.timeoutMs ?? 25000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_AI_TIMEOUT_MS) invalid("超时时间需为 1–180 秒");
  if (provider === "off") return completeConfig(provider, "", "", "", [], timeoutMs);
  const endpoint = endpointUrl(input.endpoint || DEFAULTS[provider].endpoint);
  const model = typeof input.model === "string" ? input.model.trim() : DEFAULTS[provider].model;
  if (!model || model.length > 200 || /[\u0000-\u001f\u007f]/u.test(model)) invalid("请填写有效的模型名称（最多 200 字符）");
  const preserve = current?.provider === provider && current.endpoint === endpoint;
  if (input.clearApiKey !== undefined && typeof input.clearApiKey !== "boolean") invalid("清除密钥选项必须为布尔值");
  if (input.apiKey !== undefined && typeof input.apiKey !== "string") invalid("API Key 必须是文本");
  const apiKey = input.clearApiKey ? "" : input.apiKey?.trim() || (preserve ? current.apiKey || "" : "");
  if (apiKey.length > 8192 || /[^\x20-\x7e]/u.test(apiKey)) invalid("API Key 含不支持的字符或长度超过限制");
  const rows = input.headers ?? [];
  if (!Array.isArray(rows) || rows.length > 20) invalid("自定义请求头最多 20 行");
  const known = new Map((preserve ? current.headers || [] : []).map(header => [header.name.toLowerCase(), header.value]));
  const used = new Set();
  const headers = rows.map(row => {
    if (!row || typeof row.name !== "string") invalid("请填写请求头名称");
    const name = row.name.trim();
    const lower = name.toLowerCase();
    if (!name || name.length > 128 || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name)) invalid("请求头名称只能包含合法的 HTTP 名称字符");
    if (FORBIDDEN_HEADERS.has(lower)) invalid(`不能自定义 ${name} 请求头`);
    if (used.has(lower)) invalid(`请求头 ${name} 重复，请保留一行`);
    used.add(lower);
    if (row.value !== undefined && typeof row.value !== "string") invalid("请求头的值必须是文本");
    const value = row.value || (row.keep === true ? known.get(lower) : "");
    if (value === undefined) invalid(`请重新填写 ${name} 请求头的值`);
    if (value.length > 4096 || /[^\t\x20-\x7e\x80-\xff]/u.test(value)) invalid(`请求头 ${name} 的值含不支持的字符或长度超过限制`);
    return { name, value };
  });
  const config = completeConfig(provider, endpoint, model, apiKey, headers, timeoutMs);
  if (!config.enabled && !allowDisabled) invalid("请填写 Groq API Key 或 Authorization 请求头");
  return config;
}

export function loadAiSettings(filename, fallback) {
  if (fallback.managed) return fallback;
  if (!fs.existsSync(filename)) return fallback;
  try { return normalizeAiSettings(JSON.parse(fs.readFileSync(filename, "utf8"))); }
  catch { console.warn("AI 配置文件无效，已使用环境配置。"); return fallback; }
}

export function saveAiSettings(filename, config) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const { provider, endpoint, model, timeoutMs, apiKey, headers } = config;
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, provider, endpoint, model, timeoutMs, apiKey, headers }, null, 2), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, filename);
  } catch {
    try { fs.unlinkSync(temporary); } catch {}
    const error = new Error("AI 配置保存失败，请检查本地文件写入权限"); error.status = 500; throw error;
  }
}
