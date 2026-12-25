/**
 * memory-tools 扩展：长期记忆（Notion 唯一 active 源）。
 *
 * 2026-10-22 起：
 *  - 写入只进 Notion Memory 数据库（Memory 库）。
 *  - recall 默认查 Notion；只有 source=archive 才读本地冻结归档。
 *  - forget 只把页面状态改为 archived，不删除页面。
 *  - 本地 memory/long-term/*.jsonl 是 2026-10-22 前的只读归档，绝不写入。
 *
 * 目录与检索：
 *  - 主进程直接从 Memory 库 active 条目自动生成 [记忆目录]，不再维护独立第二张目录表。
 *  - 仅保留 3 类可写记忆：memory / taste / project；profile 与 context 已退役禁止写入，读取/归档仍兼容历史行。
 *
 * 身份：使用者标识由主程序经 PI_USER_ID 注入；Notion 配置经
 * NOTION_TOKEN / NOTION_MEMORY_DS / NOTION_MEMORY_DB 注入。
 */

interface ExtensionAPI {
  registerTool(tool: ToolRegistration): void;
}

interface ToolRegistration {
  name: string;
  label: string;
  description: string;
  promptSnippet: string;
  parameters: Record<string, unknown>;
  execute(toolCallId: string, params: Record<string, unknown>): Promise<ToolResult>;
}

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  details?: Record<string, unknown>;
}

import path from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { rankByQuery } from "../../../src/memory.ts";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(MODULE_DIR, "../../..");
const MEM_DIR = path.join(ROOT_DIR, "memory", "long-term");
/** 主进程的 Notion 记忆缓存目录（见 src/notion-memory.ts 的 NotionMemoryCache） */
const CACHE_DIR = path.join(ROOT_DIR, "data");
const CACHE_DIRTY_FILE = path.join(CACHE_DIR, "notion-memory-cache.dirty");

const TOKEN = (process.env.NOTION_TOKEN ?? "").trim();
const DATA_SOURCE_ID = (process.env.NOTION_MEMORY_DS ?? "").trim();
const DATABASE_ID = (process.env.NOTION_MEMORY_DB ?? "").trim();
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";
const TIMEOUT_MS = 15_000;
const MAX_TEXT_LEN = 400;
const MAX_PROJECT_TEXT_LEN = 200;
const MAX_PROJECT_ENTRIES = 10;
const MAX_TITLE_LEN = 34;
const MAX_BASIS_INPUT_LEN = 100;
const MAX_BASIS_SNIPPET_LEN = 60;
const MAX_BASIS_HISTORY = 3;
const MAX_BASIS_TOTAL_LEN = 300;
const DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}\b/;
const SIMILAR_THRESHOLD = 0.7;
const MAX_LIST_LINES = 100;
const RECALL_MIN_SCORE = 0.05;
const RECALL_TOP_RATIO = 0.2;

export const WRITABLE_KINDS = ["memory", "taste", "project"] as const;
export type WritableKind = (typeof WRITABLE_KINDS)[number];
const ALL_KINDS = ["memory", "taste", "project", "profile", "context"] as const;
type StoredKind = (typeof ALL_KINDS)[number];

interface Entry {
  pageId: string;
  id: string;
  title?: string;
  text: string;
  kind: StoredKind;
  status: string;
  source: string;
  scope: string;
  date?: string;
  basis?: string;
  keywords?: string;
}

interface LocalEntry {
  id: string;
  t: string;
  text: string;
}

function text(t: string): ToolResult {
  return { content: [{ type: "text", text: t }] };
}

function configured(): string | undefined {
  if (!TOKEN) return "缺少 NOTION_TOKEN，无法访问 Notion 记忆。";
  if (!DATA_SOURCE_ID) return "缺少 NOTION_MEMORY_DS（Notion Memory data source id）。";
  if (!DATABASE_ID) return "缺少 NOTION_MEMORY_DB（Notion Memory database id）。";
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 写入成功后给主进程留标记：下一轮无视 TTL 重新拉一次 Notion 记忆并重建 [记忆目录]。
 * 本扩展跑在 pi 子进程里、主服务是另一个进程，只能靠文件通信；
 * 标记只是优化，写失败不影响记忆本身。
 */
function markCacheDirty(): void {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(CACHE_DIRTY_FILE, new Date().toISOString(), "utf8");
  } catch {
    /* 标记失败忽略 */
  }
}

/** 字符二元组集合（中文友好，无需分词），用于 remember 写入前去重。 */
function bigrams(s: string): Set<string> {
  const t = s.replace(/[\s，。：；、！？,.:;!?()（）【】\[\]"'“”‘’]/g, "");
  const out = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

function similarity(a: string, b: string): number {
  const A = bigrams(a);
  const B = bigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / Math.min(A.size, B.size);
}

/** Notion 是云端共享页面：邮箱、密码、令牌不原样写入。 */
function scrub(s: string): string {
  return s
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[邮箱已隐藏]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{10,}/gi, "Bearer [已隐藏]")
    .replace(/\b(?:ntn_|ghp_|tvly-|sk-)[A-Za-z0-9_-]{10,}\b/g, "[密钥已隐藏]")
    .replace(/(密码|password|token|app_password|api[_-]?key|secret|密钥)\s*[:：=]\s*[^\s,，。；;、()（）【】\[\]"'“”‘’「」]+/gi, "$1：[已隐藏]");
}

function localYmd(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function cleanInlineText(s: string, maxLen: number): string {
  const normalized = scrub(s).replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen)}…` : normalized;
}

/**
 * 格式化「依据」溯源字段（始终经 scrub 脱敏）：
 *  - 实时对话轮（PI_REQUEST_ID 非空）：附 `req:<前8位>` 锚点；新建/link_to 未传 basis 时自动从 PI_REQUEST_TEXT 兜底摘录
 *  - 非对话/定时任务（PI_REQUEST_ID 为空）：有 basis 且未带 YYYY-MM-DD 前缀时补本地日期
 */
export function formatBasis(
  rawBasis: string | undefined,
  opts: {
    allowEnvFallback: boolean;
    requestId?: string;
    requestText?: string;
    now?: Date;
  },
): string | undefined {
  const ymd = localYmd(opts.now);
  const reqId = (opts.requestId ?? process.env.PI_REQUEST_ID ?? "").trim();
  const shortReq = reqId ? reqId.slice(0, 8) : "";
  const cleanBasis = rawBasis ? cleanInlineText(rawBasis, MAX_BASIS_INPUT_LEN) : "";

  if (cleanBasis) {
    if (DATE_PREFIX_RE.test(cleanBasis)) return cleanBasis;
    if (shortReq) return `${ymd} 对话（req:${shortReq}）：${cleanBasis}`;
    return `${ymd} ${cleanBasis}`;
  }

  if (!opts.allowEnvFallback || !shortReq) return undefined;
  const reqText = opts.requestText ?? process.env.PI_REQUEST_TEXT ?? "";
  const snippet = cleanInlineText(reqText, MAX_BASIS_SNIPPET_LEN);
  return snippet ? `${ymd} 对话（req:${shortReq}）：「${snippet}」` : `${ymd} 对话（req:${shortReq}）`;
}

/**
 * 合并「依据」历史：
 *  - 未提供新 basis 时原样保留旧值（绝不清空）
 *  - 提供新 basis 时按 `；` 追加、去重、最多保留最近 3 条且总长控制在 300 字内（优先丢最旧）
 */
export function mergeBasis(existingBasis: string | undefined, nextBasis: string | undefined): string | undefined {
  const incoming = nextBasis ? scrub(nextBasis).replace(/\s+/g, " ").trim() : "";
  if (!incoming) return existingBasis;

  const existingItems = (existingBasis ?? "")
    .split("；")
    .map((item) => scrub(item).replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const deduped = existingItems.filter((item) => item !== incoming);
  deduped.push(incoming);

  const kept = deduped.slice(-MAX_BASIS_HISTORY);
  while (kept.length > 1 && kept.join("；").length > MAX_BASIS_TOTAL_LEN) {
    kept.shift();
  }
  if (kept.length === 1 && kept[0].length > MAX_BASIS_TOTAL_LEN) {
    kept[0] = `${kept[0].slice(0, MAX_BASIS_TOTAL_LEN - 1)}…`;
  }
  return kept.join("；") || undefined;
}

function plain(rt: unknown): string {
  if (!Array.isArray(rt)) return "";
  return rt
    .map((x) => {
      const item = x as { plain_text?: string; text?: { content?: string } };
      return item.plain_text ?? item.text?.content ?? "";
    })
    .join("");
}

function textProp(value: unknown): string {
  const v = value as { title?: unknown; rich_text?: unknown } | undefined;
  if (!v) return "";
  return plain(v.title) || plain(v.rich_text);
}

function selectProp(value: unknown): string {
  const v = value as { select?: { name?: string } } | undefined;
  return v?.select?.name ?? "";
}

function dateProp(value: unknown): string | undefined {
  const v = value as { date?: { start?: string } } | undefined;
  return v?.date?.start;
}

function toEntry(page: { id: string; properties?: Record<string, unknown> }): Entry | undefined {
  const props = page.properties ?? {};
  const title = textProp(props["名称"]).trim();
  const body = textProp(props["内容"]).trim() || title;
  if (!body) return undefined;
  const rawKind = selectProp(props["类型"]) || "memory";
  const kind: StoredKind = ALL_KINDS.includes(rawKind as StoredKind) ? (rawKind as StoredKind) : "memory";
  return {
    pageId: page.id,
    id: textProp(props["ID"]).trim() || page.id,
    ...(title ? { title } : {}),
    text: body,
    kind,
    status: selectProp(props["状态"]) || "active",
    source: selectProp(props["来源"]),
    scope: selectProp(props["作用域"]),
    date: dateProp(props["时间"]),
    basis: textProp(props["依据"]) || undefined,
    keywords: textProp(props["关键词"]) || undefined,
  };
}

let lastCallAt = 0;

/** 与 src/notion-memory.ts 一致：网络层异常最多 3 次，退避 300ms / 800ms。 */
const NETWORK_ATTEMPTS = 3;
const NETWORK_RETRY_DELAYS_MS = [300, 800];
/** 原有 429 退避：900ms × 次数，最多 4 次尝试（前 3 次等待后重试）。 */
const RATE_LIMIT_ATTEMPTS = 4;
const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

function errorCode(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : "";
}

/** 错误描述带上 cause 的 code 与 message，避免只剩 TypeError: fetch failed。 */
function describeCause(cause: unknown, depth = 0): string {
  if (cause == null || depth > 3) return "";
  if (cause instanceof Error) {
    const code = errorCode(cause);
    const nested = describeCause((cause as { cause?: unknown }).cause, depth + 1);
    const self = `${code ? `${code}: ` : ""}${cause.message}`;
    return nested ? `${self} (cause ${nested})` : self;
  }
  if (typeof cause === "object") {
    const code = errorCode(cause);
    const message = (cause as { message?: unknown }).message;
    return [code, typeof message === "string" ? message : ""].filter(Boolean).join(": ");
  }
  return String(cause);
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = errorCode(error);
  const head = `${error.name}${code ? ` ${code}` : ""}: ${error.message}`;
  const cause = describeCause((error as { cause?: unknown }).cause);
  return cause ? `${head} (cause ${cause})` : head;
}

function matchesRetryableNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return RETRYABLE_NETWORK_CODES.has(errorCode(error));
  if (RETRYABLE_NETWORK_CODES.has(errorCode(error))) return true;
  if (error.name === "AbortError" || error.name === "TimeoutError" || error instanceof TypeError) return true;
  return /fetch failed|socket hang up|connect timeout|network/i.test(error.message);
}

/** 对齐 notion-memory.ts：本错误或 cause 上的传输层失败才重试。 */
function isRetryableNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (matchesRetryableNetworkError(error)) return true;
  return matchesRetryableNetworkError((error as { cause?: unknown }).cause);
}

function failure(method: string, apiPath: string, error: unknown, kind: "网络错误" | "失败"): Error {
  const normalized = error instanceof Error ? error : new Error(String(error));
  return new Error(`${method} ${apiPath} ${kind}：${describeError(normalized)}`, { cause: normalized });
}

/**
 * 单次 Notion API 调用。
 *  - 网络层（fetch failed / ECONNRESET / AbortError / TimeoutError / TypeError / cause code）：3 次，300ms / 800ms
 *  - 429：保持原退避（900ms × 次数，最多 4 次）
 *  - 其它 HTTP 4xx/5xx：不重试
 */
async function call<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
  const wait = 320 - (Date.now() - lastCallAt);
  if (wait > 0) await sleep(wait);
  lastCallAt = Date.now();

  let networkAttempt = 0;
  let lastError: Error | undefined;
  for (let attempt = 0; attempt < RATE_LIMIT_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res: Awaited<ReturnType<typeof fetch>>;
    try {
      res = await fetch(NOTION_API + apiPath, {
        method,
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Notion-Version": NOTION_VERSION,
          "Content-Type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      const normalized = error instanceof Error ? error : new Error(String(error));
      lastError = normalized;
      networkAttempt++;
      if (!isRetryableNetworkError(normalized)) throw failure(method, apiPath, normalized, "失败");
      if (networkAttempt >= NETWORK_ATTEMPTS) throw failure(method, apiPath, normalized, "网络错误");
      await sleep(NETWORK_RETRY_DELAYS_MS[networkAttempt - 1] ?? 800);
      continue;
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 429 && attempt < RATE_LIMIT_ATTEMPTS - 1) {
      await sleep(900 * (attempt + 1));
      continue;
    }
    const json = (await res.json().catch(() => ({}))) as { message?: string };
    if (!res.ok) throw new Error(`${method} ${apiPath} → ${res.status} ${json.message ?? ""}`.trim());
    return json as T;
  }
  throw lastError ?? new Error(`${method} ${apiPath} 被限流`);
}

async function listActive(kind?: StoredKind): Promise<Entry[]> {
  const out: Entry[] = [];
  let cursor: string | undefined;
  do {
    const page = await call<{ results?: Array<{ id: string; properties?: Record<string, unknown> }>; has_more?: boolean; next_cursor?: string }>(
      "POST",
      `/data_sources/${DATA_SOURCE_ID}/query`,
      { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) },
    );
    for (const item of page.results ?? []) {
      const entry = toEntry(item);
      if (!entry || entry.status === "archived") continue;
      if (kind && entry.kind !== kind) continue;
      out.push(entry);
    }
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);
  return out;
}

export function titleOf(rawText: string, explicitTitle?: string): string {
  const custom = explicitTitle ? scrub(explicitTitle).replace(/\s+/g, " ").trim() : "";
  if (custom) {
    return custom.length > MAX_TITLE_LEN ? `${custom.slice(0, MAX_TITLE_LEN)}…` : custom;
  }
  const clean = scrub(rawText).replace(/\s+/g, " ").trim();
  const firstClause = /^([^。！？；\n]{6,24})[。！？；\n]/.exec(clean)?.[1]?.trim();
  if (firstClause) return firstClause;
  return clean.length > 24 ? `${clean.slice(0, 24)}…` : clean;
}

function scopeOf(source: string, kind: WritableKind): string {
  if (kind === "project") return "project";
  if (/Refined-X|博客|站点|Cloudflare|wrangler|og-default/i.test(source)) return "project";
  if (/企鹅主任|napcatqq|QQ ?bot|QQbot|娱乐模式|replyFrequency/i.test(source)) return "project";
  if (/kimi|agent_dispatch|委派|coding agent|\bCA\b/.test(source)) return "project";
  if (/Notion|notion-map|notion_sync/i.test(source)) return "project";
  if (/Telegram|tg-bridge|邮箱|Gmail|邮件|浏览器|browser|ego lite|Chrome|CDP|代理|proxy|v2ray|Shadowrocket|视频|video_subtitle|字幕/i.test(source)) return "pa";
  return "personal";
}

function props(
  entry: { text: string; title?: string; id: string; t?: string; basis?: string; keywords?: string },
  kind: WritableKind,
  scope: string,
): Record<string, unknown> {
  return {
    名称: { title: [{ type: "text", text: { content: titleOf(entry.text, entry.title) } }] },
    内容: { rich_text: [{ type: "text", text: { content: entry.text } }] },
    ID: { rich_text: [{ type: "text", text: { content: entry.id } }] },
    类型: { select: { name: kind } },
    状态: { select: { name: "active" } },
    来源: { select: { name: "pa" } },
    作用域: { select: { name: scope } },
    ...(entry.basis !== undefined
      ? { 依据: { rich_text: entry.basis ? [{ type: "text", text: { content: entry.basis } }] : [] } }
      : {}),
    ...(entry.keywords !== undefined
      ? { 关键词: { rich_text: entry.keywords ? [{ type: "text", text: { content: entry.keywords } }] : [] } }
      : {}),
    ...(entry.t ? { 时间: { date: { start: entry.t } } } : {}),
  };
}

function bodyBlocks(
  entry: { text: string; id: string; t?: string; basis?: string },
  kind: WritableKind,
): Array<Record<string, unknown>> {
  const line = (content: string) => ({
    object: "block",
    type: "paragraph",
    paragraph: { rich_text: [{ type: "text", text: { content } }] },
  });
  return [
    line(`来源：pa · ${kind}${entry.t ? ` · 写入 ${entry.t.slice(0, 10)}` : ""}`),
    line(entry.text),
    ...(entry.basis ? [line(`依据：${entry.basis}`)] : []),
    line(`条目ID：${entry.id}`),
  ];
}

async function rewriteBody(pageId: string, blocks: Array<Record<string, unknown>>): Promise<void> {
  const kids = await call<{ results?: Array<{ id: string }> }>("GET", `/blocks/${pageId}/children?page_size=100`);
  for (const block of kids.results ?? []) await call("DELETE", `/blocks/${block.id}`);
  await call("PATCH", `/blocks/${pageId}/children`, { children: blocks });
}

async function createEntry(
  rawText: string,
  kind: WritableKind,
  opts: { title?: string; basis?: string; keywords?: string } = {},
): Promise<string> {
  const id = newId();
  const now = new Date().toISOString();
  const scope = scopeOf(rawText, kind);
  await call("POST", "/pages", {
    parent: { database_id: DATABASE_ID },
    properties: props(
      {
        text: rawText,
        ...(opts.title ? { title: opts.title } : {}),
        id,
        t: now,
        ...(opts.basis ? { basis: opts.basis } : {}),
        ...(opts.keywords ? { keywords: opts.keywords } : {}),
      },
      kind,
      scope,
    ),
    children: bodyBlocks({ text: rawText, id, t: now, ...(opts.basis ? { basis: opts.basis } : {}) }, kind),
  });
  return id;
}

function crossTypeHint(target: Entry, score: number): string {
  return [
    `发现一条相似的 [${target.kind}] 条目（id=${target.id}，相似度 ${score.toFixed(2)}）：`,
    `"${target.text}"`,
    "",
    "先不要重复新建。请判断：",
    `1) 同一件事，只是类型判断不同 → merge_with:"${target.id}"（合并/改类型）`,
    `2) 事实与原则/依据的关系 → link_to:"${target.id}"（新建并关联）`,
    "3) 确实是新增信息 → force_new:true",
  ].join("\n");
}

function checkProjectCap(entries: Entry[], kind: WritableKind, excludePageId?: string): string | undefined {
  if (kind !== "project") return undefined;
  const projects = entries.filter((e) => e.kind === "project" && e.pageId !== excludePageId);
  if (projects.length < MAX_PROJECT_ENTRIES) return undefined;
  const list = projects.map((e) => `- ${e.id} | ${e.title || titleOf(e.text)}`).join("\n");
  return [
    `project 分类已达上限（当前 ${projects.length}/${MAX_PROJECT_ENTRIES} 条），禁止直接新建。`,
    "请先用 merge_with 合并到现有项目条目，或用 forget 归档过时/已结束项目：",
    list,
  ].join("\n");
}

function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function currentUser(): string {
  return (process.env.PI_USER_ID ?? "").trim();
}

function archiveFile(userId: string): string {
  return path.join(MEM_DIR, `${userId.replace(/[^0-9A-Za-z_-]/g, "") || "unknown"}.jsonl`);
}

function readJsonl(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line) as Record<string, unknown>;
      if (typeof item.text === "string" && item.text) out.push(item);
    } catch {
      /* 跳过坏行 */
    }
  }
  return out;
}

/** 本地只读归档：2026-10-22 前的长期记忆，默认不读。 */
function readArchive(query: string, kind?: StoredKind): Entry[] {
  const userId = currentUser();
  const main = readJsonl(archiveFile(userId)) as unknown as LocalEntry[];
  const tasteFile = path.join(MEM_DIR, "taste.jsonl");
  const tasteIds = new Set(
    readJsonl(tasteFile)
      .map((x) => String(x.id ?? ""))
      .filter(Boolean),
  );
  const entries: Entry[] = main.map((e) => ({
    pageId: "",
    id: e.id,
    text: e.text,
    kind: (tasteIds.has(e.id) ? "taste" : "memory") as StoredKind,
    status: "archive",
    source: "本地归档",
    scope: "",
    date: e.t,
  }));
  const filtered = entries.filter((e) => !kind || e.kind === kind);
  if (!query) return filtered;
  const qLower = query.toLowerCase();
  const exact = qLower.length >= 2 ? filtered.filter((e) => e.text.toLowerCase().includes(qLower)) : [];
  if (exact.length > 0) return exact.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  const scores = rankByQuery(query, filtered.map((e) => e.text));
  const top = scores.length ? Math.max(...scores) : 0;
  if (top <= 0) return [];
  const cutoff = Math.max(RECALL_MIN_SCORE, top * RECALL_TOP_RATIO);
  return filtered
    .map((e, i) => ({ e, s: scores[i] ?? 0 }))
    .filter((x) => x.s >= cutoff)
    .sort((a, b) => b.s - a.s)
    .slice(0, 20)
    .map((x) => x.e);
}

function formatEntries(entries: Entry[], total: number, label: string, query: string, totalLabel = "active"): string {
  if (entries.length === 0) {
    return `${label}里没有找到${query ? `含「${query}」的` : ""}条目（共 ${total} 条 ${totalLabel}）。`;
  }
  const lines = entries.slice(0, MAX_LIST_LINES).map((e) => {
    const titlePart = e.title && !e.text.startsWith(e.title) ? `【${e.title}】` : "";
    return `- [${e.kind}] ${e.id} | ${titlePart}${e.text}${e.basis ? `（依据：${e.basis}）` : ""}${e.date ? `（${e.date.slice(0, 10)}）` : ""}`;
  });
  const more = entries.length > MAX_LIST_LINES ? `\n（只列前 ${MAX_LIST_LINES} 条，共 ${entries.length} 条命中）` : "";
  return `${label}（共 ${total} 条 ${totalLabel}；命中 ${entries.length} 条）：\n${lines.join("\n")}${more}`;
}

/** 页面正文最多带多少字（按 ID 或少量命中召回原文时使用，避免把整页塞进上下文） */
const MAX_BODY_CHARS = 1500;
/** query 命中的条目不超过这个数才附页面正文 */
const MAX_BODY_ENTRIES = 3;
const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** 与 src/notion-memory.ts 的 shortPageId 一致：去连字符后末 6 位小写。 */
function shortPageId(pageId: string): string {
  const hex = String(pageId ?? "").replace(/-/g, "").trim().toLowerCase();
  return hex.length >= 6 ? hex.slice(-6) : "";
}

/** 与 src/notion-memory.ts 的 shortEntryId 一致：非 UUID 且 ≤16 位时返回紧凑条目 ID，否则回退页面短 ID。 */
function shortEntryId(entry: Pick<Entry, "id" | "pageId">): string {
  const id = String(entry.id ?? "").trim();
  if (id && !UUID_RE.test(id) && id.length <= 16) return id;
  return shortPageId(entry.pageId) || id;
}

function normalizeIdToken(raw: string): string {
  return raw.trim().replace(/^#/, "").replace(/\s+/g, "").toLowerCase();
}

/**
 * 按 ID 匹配条目（对齐 src/notion-memory.ts 的 findEntriesById）：
 *  1) 精确匹配 entry.id（忽略大小写与前导 #）
 *  2) entry.id 前缀匹配（≥4 位，如 #mv511m 或 mv511m）
 *  3) 完整 pageId（忽略连字符与大小写）或 pageId 末 6+ 位短后缀
 */
export function findEntriesById(entries: Entry[], raw: string): Entry[] {
  const token = normalizeIdToken(raw);
  if (!token) return [];
  const exact = entries.filter((entry) => entry.id.trim().toLowerCase() === token);
  if (exact.length > 0) return exact;
  if (token.length >= 4) {
    const prefix = entries.filter((entry) => entry.id.trim().toLowerCase().startsWith(token));
    if (prefix.length > 0) return prefix;
  }
  const hex = token.replace(/-/g, "");
  if (hex.length >= 6) {
    const byPage = entries.filter((entry) => {
      const normalizedPage = String(entry.pageId ?? "").replace(/-/g, "").toLowerCase();
      return normalizedPage === hex || normalizedPage.endsWith(hex);
    });
    if (byPage.length > 0) return byPage;
  }
  return [];
}

function formatAmbiguousId(raw: string, matches: Entry[]): string {
  const lines = matches.slice(0, 10).map((e) => `- [${e.kind}] ${e.id} | ${e.title || titleOf(e.text)}`);
  return `ID 前缀「${raw}」匹配到 ${matches.length} 条记忆，请使用完整条目 ID：\n${lines.join("\n")}`;
}

/** 读页面正文（GET /blocks/{pageId}/children）：按块顺序取 rich_text plain_text，块间换行。 */
async function pageBodyText(pageId: string): Promise<string> {
  const res = await call<{ results?: Array<Record<string, unknown>> }>(
    "GET",
    `/blocks/${pageId}/children?page_size=100`,
  );
  const parts: string[] = [];
  for (const block of res.results ?? []) {
    const type = typeof block?.type === "string" ? block.type : "";
    if (!type) continue;
    const payload = block[type] as { rich_text?: unknown } | undefined;
    const line = plain(payload?.rich_text).trim();
    if (line) parts.push(line);
  }
  const body = parts.join("\n").trim();
  if (!body) return "";
  return body.length > MAX_BODY_CHARS ? `${body.slice(0, MAX_BODY_CHARS)}…（正文已截断到 ${MAX_BODY_CHARS} 字）` : body;
}

/** 正文段落：读失败只降级成一句提示，不让 recall 整体失败。 */
async function bodySection(pageId: string): Promise<string> {
  try {
    const body = await pageBodyText(pageId);
    return body ? `页面正文要点：\n${body}` : "页面正文为空（属性列已含内容）。";
  } catch (error) {
    return `页面正文读取失败（${error instanceof Error ? error.message : error}），只返回属性列内容。`;
  }
}

async function formatRecallWithBodies(
  hits: Entry[],
  total: number,
  label: string,
  query: string,
): Promise<string> {
  const head = formatEntries(hits, total, label, query);
  if (hits.length === 0 || hits.length > MAX_BODY_ENTRIES) return head;
  const bodies: string[] = [];
  for (const entry of hits) {
    const shortId = shortEntryId(entry);
    const pageShort = shortPageId(entry.pageId);
    const tag = pageShort && pageShort !== shortId ? `#${shortId} · #${pageShort}` : `#${shortId}`;
    bodies.push(`— ${entry.id}（${tag} · ${entry.pageId}）\n${await bodySection(entry.pageId)}`);
  }
  return `${head}\n\n${bodies.join("\n\n")}`;
}

const SCHEMA_REMEMBER = {
  type: "object",
  properties: {
    text: {
      type: "string",
      description: "长期记忆的正文内容（最多 400 字；kind=project 最多 200 字，只留稳定约定与现状）",
    },
    title: {
      type: "string",
      description: "可选：10-20 字简洁中文标题/主题摘要（写入 Notion「名称」列，用于自动生成的 [记忆目录]；省略时自动从 text 截取）",
    },
    kind: {
      type: "string",
      enum: WRITABLE_KINDS,
      description:
        "类型（仅 3 类）：memory=长期事实与配置（默认），taste=回答/做事偏好（一句话原则），project=项目约定与状态（上限 10 条、单条 ≤200 字）。profile 与 context 已退役不可写，临时/一次性事项不入长期记忆。",
    },
    merge_with: {
      type: "string",
      description:
        "要合并更新的现有条目 ID、短 ID（如 #mv511m）或页面 ID。新建前先核对 [记忆目录]，同主题（含缩写差异如 cf/Cloudflare、ca/pa）优先用 merge_with 合并，避免拆成重复条目。",
    },
    link_to: {
      type: "string",
      description: "新条目要关联的现有条目 ID、短 ID 或页面 ID",
    },
    force_new: {
      type: "boolean",
      description: "确认是独立条目时，跳过跨类型相似提示",
    },
    keywords: {
      type: "string",
      description: "可选检索词，逗号分隔（建议 2-5 个，含常见缩写与全称，如 cf,Cloudflare）",
    },
    basis: {
      type: "string",
      description:
        "可选依据/来源（建议 ≤100 字，如用户原话摘录或核验过的文件名，写入 Notion「依据」列便于溯源；实时对话新建未传时自动按本轮请求摘要补齐，merge_with 未传时保留原依据）",
    },
  },
  required: ["text"],
};

const SCHEMA_RECALL = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description: "Memory 条目 ID、短 ID 前缀（如 #mv511m 或 mv511m）或 Notion 页面 ID（含末 6 位短 ID）",
    },
    query: { type: "string", description: "检索关键词（支持多词检索，如「cf 博客」或「kimi 委派」）" },
    kind: { type: "string", enum: ALL_KINDS, description: "可选：只查某一类（含历史 profile/context 兼容读取）" },
    source: {
      type: "string",
      enum: ["notion", "archive"],
      description: "notion 为当前库（默认），archive 为 2026-10-22 前的只读归档",
    },
  },
  required: [],
};

const SCHEMA_FORGET = {
  type: "object",
  properties: {
    target: { type: "string", description: "要归档的记忆 ID、短 ID（如 #mv511m）、页面 ID 或文本片段" },
    reason: { type: "string", description: "可选：归档原因（会写进页面正文）" },
  },
  required: ["target"],
};

export default function memoryToolsExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "remember",
    label: "Remember",
    description:
      "写入或更新一条 Notion 长期记忆。写入前先检查本轮 [记忆目录]，同主题条目（含缩写/别名如 cf 与 Cloudflare、ca 与 pa）务必用 merge_with 合并更新，不要重复新建；建议提供 10-20 字简洁 title 和简短 basis（来源/原话摘录，≤100 字，便于溯源）。仅 3 类：memory=事实配置，taste=偏好原则，project=项目约定（上限 10 条、单条 ≤200 字）；profile 与 context 已退役不可写，临时/一次性事项不入长期记忆。不存一次性链接清单、单次 PR/排错日志、一次性外部事务、SYSTEM.md 已有规则、代码做不到的能力或未采纳的外部观点。",
    promptSnippet: "remember: persist or merge an entry in Notion memory (3 kinds: memory/taste/project; check [记忆目录] first, merge_with same-topic entries, pass 10-20 char title and concise basis)",
    parameters: SCHEMA_REMEMBER,
    async execute(_id, params) {
      const problem = configured();
      if (problem) return text(problem);
      const raw = scrub(String(params.text ?? "").trim());
      if (!raw) return text("要记住的内容为空。");
      if (raw.length > MAX_TEXT_LEN) return text(`内容太长（${raw.length} 字），请压缩到 ${MAX_TEXT_LEN} 字以内。`);

      const rawKind = params.kind === undefined ? undefined : String(params.kind).trim();
      if (rawKind === "profile") {
        return text(
          "profile 类型已退役，不再允许写入。常驻系统规则请写在 SYSTEM.md；偏好请用 taste，事实请用 memory，项目请用 project。",
        );
      }
      if (rawKind === "context") {
        return text(
          "context 类型已退役，不再允许写入。临时或一次性事项不要存入长期记忆；长期偏好请用 taste，长期事实请用 memory，稳定项目约定请用 project。",
        );
      }
      if (rawKind && !WRITABLE_KINDS.includes(rawKind as WritableKind)) {
        return text(`不支持的记忆类型「${rawKind}」，只允许：${WRITABLE_KINDS.join(" / ")}。`);
      }

      const explicitTitle = String(params.title ?? "").trim() || undefined;
      const rawBasis = params.basis === undefined ? undefined : String(params.basis).trim() || undefined;
      const mergeWith = String(params.merge_with ?? "").trim();
      const linkTo = String(params.link_to ?? "").trim();
      const keywords = String(params.keywords ?? "").trim();
      const now = new Date().toISOString();
      const entries = await listActive();

      if (mergeWith) {
        const matches = findEntriesById(entries, mergeWith);
        if (matches.length === 0) return text(`没有找到要合并的条目：${mergeWith}`);
        if (matches.length > 1) return text(formatAmbiguousId(mergeWith, matches));
        const target = matches[0];
        const kind: WritableKind = rawKind
          ? (rawKind as WritableKind)
          : WRITABLE_KINDS.includes(target.kind as WritableKind)
            ? (target.kind as WritableKind)
            : "memory";
        if (kind === "project" && raw.length > MAX_PROJECT_TEXT_LEN) {
          return text(`project 条目太长（${raw.length} 字），请精简到 ${MAX_PROJECT_TEXT_LEN} 字以内（只保留稳定项目约定与现状）。`);
        }
        const capErr = checkProjectCap(entries, kind, target.pageId);
        if (capErr) return text(capErr);
        const scope =
          target.kind === "profile" || target.kind === "context"
            ? scopeOf(raw, kind)
            : target.scope || scopeOf(raw, kind);
        const basis = mergeBasis(target.basis, formatBasis(rawBasis, { allowEnvFallback: false }));
        const mergedKeywords = keywords || target.keywords;
        const nextTitle = titleOf(raw, explicitTitle);
        await call("PATCH", `/pages/${target.pageId}`, {
          properties: props(
            {
              text: raw,
              title: nextTitle,
              id: target.id,
              t: now,
              ...(basis ? { basis } : {}),
              ...(mergedKeywords ? { keywords: mergedKeywords } : {}),
            },
            kind,
            scope,
          ),
        });
        await rewriteBody(
          target.pageId,
          bodyBlocks({ text: raw, id: target.id, t: now, ...(basis ? { basis } : {}) }, kind),
        );
        markCacheDirty();
        return text(`已合并到原有条目（${kind}，id=${target.id}，标题「${nextTitle}」）：\n旧：${target.text}\n新：${raw}`);
      }

      const kind: WritableKind = (rawKind as WritableKind) || "memory";
      if (kind === "project" && raw.length > MAX_PROJECT_TEXT_LEN) {
        return text(`project 条目太长（${raw.length} 字），请精简到 ${MAX_PROJECT_TEXT_LEN} 字以内（只保留稳定项目约定与现状）。`);
      }

      if (linkTo) {
        const matches = findEntriesById(entries, linkTo);
        if (matches.length === 0) return text(`没有找到要关联的条目：${linkTo}`);
        if (matches.length > 1) return text(formatAmbiguousId(linkTo, matches));
        const target = matches[0];
        const capErr = checkProjectCap(entries, kind);
        if (capErr) return text(capErr);
        const targetRef = target.id || target.pageId;
        const formattedBasis = formatBasis(rawBasis, { allowEnvFallback: true });
        const basis = formattedBasis
          ? formattedBasis.includes(`关联:${targetRef}`)
            ? formattedBasis
            : `${formattedBasis}（关联:${targetRef}）`
          : `关联:${targetRef}`;
        const nextTitle = titleOf(raw, explicitTitle);
        const id = await createEntry(raw, kind, { title: nextTitle, basis, keywords: keywords || undefined });
        markCacheDirty();
        return text(`已新建并关联（${kind}，id=${id}，标题「${nextTitle}」）→ [${target.kind}] ${targetRef}：${raw}`);
      }

      if (!params.force_new) {
        const exact = entries.find((e) => e.text === raw);
        if (exact) {
          if (exact.kind === kind) return text(`这条已经在记忆里了（${kind}，id=${exact.id}）：${raw}`);
          return text(crossTypeHint(exact, 1));
        }
        const best = entries.map((e) => ({ e, s: similarity(e.text, raw) })).sort((a, b) => b.s - a.s)[0];
        if (best && best.s >= SIMILAR_THRESHOLD) {
          if (best.e.kind === kind) {
            const scope = best.e.scope || scopeOf(raw, kind);
            const basis = mergeBasis(best.e.basis, formatBasis(rawBasis, { allowEnvFallback: false }));
            const mergedKeywords = keywords || best.e.keywords;
            const nextTitle = titleOf(raw, explicitTitle);
            await call("PATCH", `/pages/${best.e.pageId}`, {
              properties: props(
                {
                  text: raw,
                  title: nextTitle,
                  id: best.e.id,
                  t: now,
                  ...(basis ? { basis } : {}),
                  ...(mergedKeywords ? { keywords: mergedKeywords } : {}),
                },
                kind,
                scope,
              ),
            });
            await rewriteBody(
              best.e.pageId,
              bodyBlocks({ text: raw, id: best.e.id, t: now, ...(basis ? { basis } : {}) }, kind),
            );
            markCacheDirty();
            return text(`已更新原有 Notion 记忆条目（${kind}，id=${best.e.id}，标题「${nextTitle}」）：\n旧：${best.e.text}\n新：${raw}`);
          }
          return text(crossTypeHint(best.e, best.s));
        }
      }

      const capErr = checkProjectCap(entries, kind);
      if (capErr) return text(capErr);
      const nextTitle = titleOf(raw, explicitTitle);
      const basis = formatBasis(rawBasis, { allowEnvFallback: true });
      const id = await createEntry(raw, kind, {
        title: nextTitle,
        ...(basis ? { basis } : {}),
        keywords: keywords || undefined,
      });
      markCacheDirty();
      return text(`已写入 Notion（${kind}，id=${id}，标题「${nextTitle}」）：${raw}`);
    },
  });

  pi.registerTool({
    name: "recall",
    label: "Recall",
    description:
      "按条目 ID（支持完整 ID、#短ID 前缀或页面短 ID）、关键词（支持多词）或类型查询 Notion 长期记忆原文。",
    promptSnippet: "recall: fetch Notion memory entries by id/short-id prefix or multi-keyword query",
    parameters: SCHEMA_RECALL,
    async execute(_id, params) {
      const query = String(params.query ?? "").trim();
      const rawId = String(params.id ?? "").trim();
      const kind = ALL_KINDS.includes(params.kind as StoredKind) ? (params.kind as StoredKind) : undefined;
      const source = String(params.source ?? "notion");
      if (source === "archive") {
        const entries = readArchive(query, kind);
        const total = readJsonl(archiveFile(currentUser())).length;
        return text(formatEntries(entries, total, "本地只读归档（2026-10-22 前）", query, "归档"));
      }
      const problem = configured();
      if (problem) {
        const entries = readArchive(query, kind);
        const total = readJsonl(archiveFile(currentUser())).length;
        return text(`${problem}\n已降级到本地只读归档。\n${formatEntries(entries, total, "本地只读归档（2026-10-22 前）", query, "归档")}`);
      }
      try {
        // id 优先于 query：支持完整条目 ID、#短ID 前缀（如 #mv511m）和页面 ID/短后缀。
        if (rawId) {
          const all = await listActive();
          const scopeEntries = kind ? all.filter((e) => e.kind === kind) : all;
          const hits = findEntriesById(scopeEntries, rawId);
          if (hits.length === 1) {
            const hit = hits[0];
            const head = formatEntries([hit], all.length, "Notion 长期记忆", rawId);
            const shortId = shortEntryId(hit);
            const pageShort = shortPageId(hit.pageId);
            const idTag = pageShort && pageShort !== shortId ? `#${shortId} · 短 id #${pageShort}` : `短 id #${shortId}`;
            return text(`${head}\npageId：${hit.pageId}（${idTag}）\n${await bodySection(hit.pageId)}`);
          }
          if (hits.length > 1) {
            return text(await formatRecallWithBodies(hits, all.length, "Notion 长期记忆", rawId));
          }
          return text(`没有找到 id=${rawId} 的记忆条目（记忆库 active ${all.length} 条）。可以不带 id 改用关键词 recall。`);
        }

        const entries = await listActive(kind);
        if (!query) {
          const sorted = [...entries].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
          return text(formatEntries(sorted, entries.length, "Notion 长期记忆", query));
        }

        // 先精确子串匹配（大小写不敏感，覆盖标题/正文/关键词）；未命中再走多词 BM25 + 长度归一化排序。
        const qLower = query.toLowerCase();
        const exact =
          qLower.length >= 2
            ? entries.filter(
                (e) =>
                  (e.title ?? "").toLowerCase().includes(qLower) ||
                  e.text.toLowerCase().includes(qLower) ||
                  (e.keywords ?? "").toLowerCase().includes(qLower),
              )
            : [];
        if (exact.length > 0) {
          const sorted = exact.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
          return text(await formatRecallWithBodies(sorted, entries.length, "Notion 长期记忆", query));
        }

        const scores = rankByQuery(
          query,
          entries.map((e) => `${e.title ?? ""} ${e.text} ${e.keywords ?? ""}`),
        );
        const top = scores.length ? Math.max(...scores) : 0;
        const cutoff = Math.max(RECALL_MIN_SCORE, top * RECALL_TOP_RATIO);
        const hit =
          top <= 0
            ? []
            : entries
                .map((e, i) => ({ e, score: scores[i] ?? 0 }))
                .filter((x) => x.score >= cutoff)
                .sort((a, b) => b.score - a.score)
                .slice(0, 20)
                .map((x) => x.e);
        return text(await formatRecallWithBodies(hit, entries.length, "Notion 长期记忆", query));
      } catch (error) {
        const entries = readArchive(query, kind);
        const total = readJsonl(archiveFile(currentUser())).length;
        return text(
          `Notion 读取失败：${error instanceof Error ? error.message : error}\n已降级到本地只读归档。\n${formatEntries(entries, total, "本地只读归档（2026-10-22 前）", query, "归档")}`,
        );
      }
    },
  });

  pi.registerTool({
    name: "forget",
    label: "Forget",
    description:
      "归档一条长期记忆（支持 ID、短 ID 或文本片段，页面保留可恢复）。仅在满足以下任一条件时归档：① 用户明确结束/放弃/叫停该事项（叫停单次操作不归档整个项目）；② 可核验的过期/失效（截止已过、关联页或仓库已删、被新代码/配置替代）；③ 已被合并、替代或收进 SYSTEM.md；④ 明显误入（命中一次性链接清单、单次 PR/排错日志、一次性外部事务、代码做不到的能力等黑名单）。绝不因很久没提或召回频率低就归档；不确定的 project 先问用户，不擅自归档。",
    promptSnippet: "forget: archive an entry in Notion memory",
    parameters: SCHEMA_FORGET,
    async execute(_id, params) {
      const problem = configured();
      if (problem) return text(problem);
      const target = String(params.target ?? "").trim();
      if (!target) return text("要归档哪条？给我 id 或文本片段。");
      const reason = String(params.reason ?? "").trim();
      const entries = await listActive();

      const byId = findEntriesById(entries, target);
      if (byId.length > 1) return text(formatAmbiguousId(target, byId));
      const hit =
        byId.length === 1
          ? byId
          : entries.filter((e) => e.text.includes(target) || (e.title ?? "").includes(target));
      if (hit.length === 0) return text(`没有匹配「${target}」的 active 记忆条目。`);

      const stamp = new Date().toISOString();
      for (const entry of hit) {
        await call("PATCH", `/pages/${entry.pageId}`, { properties: { 状态: { select: { name: "archived" } } } });
        await call("PATCH", `/blocks/${entry.pageId}/children`, {
          children: [
            {
              object: "block",
              type: "paragraph",
              paragraph: {
                rich_text: [
                  {
                    type: "text",
                    text: { content: `归档：${stamp}（来源：pa）${reason ? `；原因：${reason}` : ""}` },
                  },
                ],
              },
            },
          ],
        });
      }
      markCacheDirty();
      return text(`已归档 ${hit.length} 条（页面保留，可恢复）：\n${hit.map((e) => `- [${e.kind}] ${e.text}`).join("\n")}`);
    },
  });
}
