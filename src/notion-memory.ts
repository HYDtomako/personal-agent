import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";

/**
 * Notion Memory 数据库读取与「书本目录（Book TOC）」生成层。
 *
 * 2026-10-22 起 Notion 是唯一 active 记忆源；本地长期库只读归档。
 * 写入由 workspace/.pi/extensions/memory-tools.ts 直接调 Notion API 完成。
 *
 * 注入方式（Book TOC）：
 *  - 不再维护第二张 Notion「记忆目录」表，也不再按二元组覆盖率硬截断 800 字。
 *  - 直接基于 active Memory 条目生成一份紧凑目录：
 *    - `taste`：直接单行展开为行为偏好规则，靠模型语义始终生效
 *    - `project` / `memory`：单行目录（类型 + 标题/摘要 + 可选短关键词 + #ID），需要细节时由模型调 recall
 *  - 旧 `profile` / `context` 类型已退役：读取时宽容保留类型名以便跳过，不再注入目录。
 */

export const MEMORY_KINDS = ["memory", "taste", "project"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
/** Notion 里可能残留旧的 `profile` / `context` 行：读取时宽容识别但不进入活跃目录。 */
export type StoredMemoryKind = MemoryKind | "profile" | "context";

export interface NotionMemoryEntry {
  pageId: string;
  id: string;
  /** Notion `名称` 标题列（若与正文重复或为空可省略） */
  title?: string;
  text: string;
  kind: StoredMemoryKind;
  status: string;
  source: string;
  scope: string;
  date?: string;
  basis?: string;
  keywords?: string;
}

export interface NotionMemoryOptions {
  token: string;
  dataSourceId: string;
  /** 单次尝试的总超时（毫秒，默认 3500） */
  timeoutMs?: number;
  /** 建连/TLS 握手超时（毫秒，默认 3000）：丢包时不再干等整轮超时 */
  connectTimeoutMs?: number;
  /** API 根地址（默认 https://api.notion.com；仅自测与代理场景用） */
  baseUrl?: string;
  log?: (message: string) => void;
}

export interface BuildMemoryTocOptions {
  /** 目录头来源标注，例如「Notion 权威（10:00 拉取）」 */
  sourceLabel?: string;
  /** 目录总字符预算（默认 6000，避免旧 800 字上限把目录砍光同时保持提示词精简） */
  maxChars?: number;
  /** 单条 taste 规则展开上限（默认 120 字，超长截断并保留 #ID 供 recall 取全文） */
  maxTasteLineChars?: number;
  /** 单条索引标题/摘要上限（默认 38 字） */
  maxSummaryChars?: number;
}

export interface MemoryTocResult {
  /** 可直接注入提示词的 `[记忆目录]` 文本；无有效条目时为空串 */
  text: string;
  /** 参与目录构建的活跃条目总数（不含 archived 与退役的 profile/context） */
  total: number;
  /** 实际放进目录文本的条目数 */
  included: number;
  /** 因字符预算未展开的条目数 */
  omitted: number;
  /** 跳过渲染的退役类型（`profile` / `context`）条目数 */
  skippedLegacy: number;
  /** 各活跃类型的条目数 */
  counts: Record<MemoryKind, number>;
}

interface NotionPage {
  id: string;
  properties?: Record<string, unknown>;
}

const API_BASE = "https://api.notion.com";
const NOTION_VERSION = "2025-09-03";
const PAGE_SIZE = 100;
const DEFAULT_TIMEOUT_MS = 3500;
const DEFAULT_CONNECT_TIMEOUT_MS = 3000;
const MAX_ATTEMPTS = 3;
/** 网络层异常（不是 429）的指数退避：300ms / 800ms */
const RETRY_DELAYS_MS = [300, 800];

const DEFAULT_TOC_MAX_CHARS = 6000;
const DEFAULT_TASTE_LINE_CHARS = 120;
const DEFAULT_SUMMARY_CHARS = 38;
const MAX_TOC_KEYWORDS = 3;
const MAX_TOC_KEYWORDS_CHARS = 24;
const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const ACTIVE_KIND_SET = new Set<string>(MEMORY_KINDS);
const RETIRED_KIND_SET = new Set<string>(["profile", "context"]);

const TOC_SECTIONS: ReadonlyArray<{ kind: MemoryKind; heading: string }> = [
  { kind: "taste", heading: "## 偏好（直接遵守）" },
  { kind: "project", heading: "## 项目（project）" },
  { kind: "memory", heading: "## 事实与配置（memory）" },
];

/** 可重试的网络层错误码（连接被重置、建连失败、DNS 抖动等） */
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 日志与注入文案里用的错误描述：错误名 + 错误码 + 消息 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = (error as NodeJS.ErrnoException).code;
  return `${error.name}${code ? ` ${code}` : ""}: ${error.message}`;
}

function isRetryableNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code ?? "";
  if (RETRYABLE_NETWORK_CODES.has(code)) return true;
  if (error.name === "AbortError" || error.name === "TimeoutError" || error instanceof TypeError) return true;
  return /fetch failed|socket hang up|connect timeout|network/i.test(error.message);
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

/**
 * Notion page id → 短 id：去掉连字符后取末 6 位小写。
 * id 缺失或去连字符后不足 6 位视为解析失败，返回空串。
 */
export function shortPageId(pageId: unknown): string {
  if (typeof pageId !== "string") return "";
  const hex = pageId.replace(/-/g, "").trim().toLowerCase();
  return hex.length >= 6 ? hex.slice(-6) : "";
}

/**
 * 目录行末尾展示的条目 ID：
 *  - 优先使用紧凑的 `entry.id`（例如 12 位 base36 `mxzgl3g6f8ji`，零碰撞且可直接传给 recall / merge_with / forget）
 *  - 若 `entry.id` 为空或本身是 UUID（旧页未填 ID 列），回退到 `shortPageId(pageId)` 末 6 位
 */
export function shortEntryId(entry: Pick<NotionMemoryEntry, "id" | "pageId">): string {
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  if (id && id.length <= 16 && !UUID_RE.test(id)) return id;
  const pageShort = shortPageId(entry.pageId);
  if (pageShort) return pageShort;
  return shortPageId(id) || id.slice(0, 12);
}

/**
 * 按 ID / 短 ID 前缀 / 页面 ID 匹配记忆条目（返回全部命中项，按精确度优先）：
 *  1. 精确匹配 `entry.id`（忽略前后空白、前导 `#` 与大小写）
 *  2. 前缀匹配 `entry.id`（去 `#` 后至少 4 字符，例如 `#mv511m` 或 `mv511m`）
 *  3. 精确或后缀匹配 `entry.pageId`（去连字符后至少 6 字符）
 */
export function findEntriesById<T extends Pick<NotionMemoryEntry, "id" | "pageId">>(entries: T[], rawId: string): T[] {
  const norm = rawId.trim().replace(/^#/, "").trim().toLowerCase();
  if (!norm) return [];
  const compact = norm.replace(/[\s-]+/g, "");

  const exact = entries.filter((entry) => {
    const eid = String(entry.id ?? "").trim().toLowerCase();
    return eid === norm || (compact.length > 0 && eid.replace(/[\s-]+/g, "") === compact);
  });
  if (exact.length > 0) return exact;

  if (norm.length >= 4) {
    const prefix = entries.filter((entry) => String(entry.id ?? "").trim().toLowerCase().startsWith(norm));
    if (prefix.length > 0) return prefix;
  }

  if (compact.length >= 6) {
    return entries.filter((entry) => {
      const hex = String(entry.pageId ?? "").replace(/-/g, "").trim().toLowerCase();
      return hex.length >= 6 && (hex === compact || hex.endsWith(compact));
    });
  }

  return [];
}

/** 按 ID / 短 ID 查第一条匹配项（精确优先）。 */
export function findEntryById<T extends Pick<NotionMemoryEntry, "id" | "pageId">>(entries: T[], rawId: string): T | undefined {
  return findEntriesById(entries, rawId)[0];
}

function cleanInline(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateClean(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  if (maxLen <= 1) return "…";
  const slice = value.slice(0, maxLen - 1);
  const floor = Math.floor((maxLen - 1) * 0.6);
  for (let i = slice.length - 1; i >= floor; i--) {
    if ("。；;！？，, ".includes(slice[i])) {
      const trimmed = slice.slice(0, i).replace(/[，,；;、\s]+$/, "");
      if (trimmed.length >= floor) return `${trimmed}…`;
    }
  }
  return `${slice.replace(/[，,；;、\s]+$/, "")}…`;
}

function entrySummary(entry: NotionMemoryEntry, maxLen: number): string {
  const rawTitle = cleanInline(entry.title ?? "");
  if (rawTitle && rawTitle !== entry.id && rawTitle !== entry.pageId) {
    return truncateClean(rawTitle, maxLen);
  }
  return truncateClean(cleanInline(entry.text), maxLen);
}

function compactKeywords(entry: NotionMemoryEntry, summary: string): string {
  const raw = entry.keywords ?? "";
  if (!raw.trim()) return "";
  const lowerSummary = summary.toLowerCase();
  const seen = new Set<string>();
  const picked: string[] = [];
  let used = 0;
  for (const part of raw.split(/[,，、｜|]+/)) {
    const word = cleanInline(part);
    if (!word) continue;
    const lower = word.toLowerCase();
    if (seen.has(lower) || lowerSummary.includes(lower)) continue;
    const added = picked.length === 0 ? word.length : word.length + 1;
    if (picked.length >= MAX_TOC_KEYWORDS || used + added > MAX_TOC_KEYWORDS_CHARS) continue;
    seen.add(lower);
    picked.push(word);
    used += added;
  }
  return picked.join("/");
}

function formatTasteLine(entry: NotionMemoryEntry, maxTasteChars: number): string {
  const rule = truncateClean(cleanInline(entry.text), maxTasteChars);
  const id = shortEntryId(entry);
  return id ? `- ${rule} #${id}` : `- ${rule}`;
}

function formatIndexLine(entry: NotionMemoryEntry, maxSummaryChars: number, includeKeywords: boolean): string {
  const summary = entrySummary(entry, maxSummaryChars);
  const kw = includeKeywords ? compactKeywords(entry, summary) : "";
  const id = shortEntryId(entry);
  return `- [${entry.kind}] ${summary}${kw ? ` · ${kw}` : ""}${id ? ` #${id}` : ""}`;
}

function normalizeStoredKind(kind: unknown): StoredMemoryKind {
  if (typeof kind === "string" && RETIRED_KIND_SET.has(kind)) return kind as "profile" | "context";
  if (typeof kind === "string" && ACTIVE_KIND_SET.has(kind)) return kind as MemoryKind;
  return "memory";
}

/**
 * 基于 active Memory 条目自动生成「书本目录（Book TOC）」：
 *  - `taste`：直接展开为单行规则，靠 LLM 语义始终生效
 *  - `project` / `memory`：紧凑单行索引（标题/摘要 + 可选短关键词 + #ID），需细节时调 recall
 *  - 退役的 `profile` / `context` 行与 `archived` 行自动跳过，绝不抛错
 */
export function buildMemoryToc(entries: NotionMemoryEntry[], opts: BuildMemoryTocOptions = {}): MemoryTocResult {
  const maxChars = Math.max(200, opts.maxChars ?? DEFAULT_TOC_MAX_CHARS);
  const baseTasteChars = Math.max(30, opts.maxTasteLineChars ?? DEFAULT_TASTE_LINE_CHARS);
  const baseSummaryChars = Math.max(16, opts.maxSummaryChars ?? DEFAULT_SUMMARY_CHARS);

  const buckets: Record<MemoryKind, NotionMemoryEntry[]> = {
    taste: [],
    project: [],
    memory: [],
  };
  let skippedLegacy = 0;
  for (const entry of entries) {
    if (!entry || entry.status === "archived") continue;
    if (!cleanInline(entry.text) && !cleanInline(entry.title ?? "")) continue;
    const kind = normalizeStoredKind(entry.kind);
    if (RETIRED_KIND_SET.has(kind)) {
      skippedLegacy++;
      continue;
    }
    buckets[kind as MemoryKind].push({ ...entry, kind });
  }

  const counts: Record<MemoryKind, number> = {
    taste: buckets.taste.length,
    project: buckets.project.length,
    memory: buckets.memory.length,
  };
  const total = counts.taste + counts.project + counts.memory;
  if (total === 0) {
    return { text: "", total: 0, included: 0, omitted: 0, skippedLegacy, counts };
  }

  const headerTitle = opts.sourceLabel ? `[记忆目录｜${opts.sourceLabel}]` : "[记忆目录]";
  const header = `${headerTitle}\n以下偏好直接遵守；项目/事实仅列目录，需细节时调 recall（传 #ID 或关键词）。`;

  const renderAll = (tasteChars: number, summaryChars: number, includeKeywords: boolean): string => {
    const sections: string[] = [header];
    for (const { kind, heading } of TOC_SECTIONS) {
      const list = buckets[kind];
      if (list.length === 0) continue;
      const lines = list.map((entry) =>
        kind === "taste"
          ? formatTasteLine(entry, tasteChars)
          : formatIndexLine(entry, summaryChars, includeKeywords),
      );
      sections.push(`${heading}\n${lines.join("\n")}`);
    }
    return sections.join("\n\n");
  };

  // 第 1 档：完整渲染（展开 taste + 带短关键词的索引行）
  const full = renderAll(baseTasteChars, baseSummaryChars, true);
  if (full.length <= maxChars) {
    return { text: full, total, included: total, omitted: 0, skippedLegacy, counts };
  }

  // 第 2 档：先收紧行宽并省去可选关键词，优先保留全部条目在场
  const tightTaste = Math.min(baseTasteChars, 80);
  const tightSummary = Math.min(baseSummaryChars, 28);
  const compact = renderAll(tightTaste, tightSummary, false);
  if (compact.length <= maxChars) {
    return { text: compact, total, included: total, omitted: 0, skippedLegacy, counts };
  }

  // 第 3 档：按优先级（taste → project → memory）逐条填入，并在预算内留出省略提示
  const footerFor = (omittedCount: number) => `\n\n（另有 ${omittedCount} 条未展开，可用 recall 按关键词或类型检索）`;
  const reserve = footerFor(total).length;
  const effectiveLimit = Math.max(header.length, maxChars - reserve);
  const outSections: string[] = [header];
  let used = header.length;
  let included = 0;

  for (const { kind, heading } of TOC_SECTIONS) {
    const list = buckets[kind];
    if (list.length === 0) continue;
    const sectionLines: string[] = [];
    const headingOverhead = 2 + heading.length; // "\n\n" + heading
    let sectionUsed = 0;

    for (const entry of list) {
      const line =
        kind === "taste"
          ? formatTasteLine(entry, tightTaste)
          : formatIndexLine(entry, tightSummary, false);
      const added = (sectionLines.length === 0 ? headingOverhead : 0) + 1 + line.length;
      if (used + sectionUsed + added > effectiveLimit) break;
      sectionLines.push(line);
      sectionUsed += added;
      included++;
    }

    if (sectionLines.length > 0) {
      outSections.push(`${heading}\n${sectionLines.join("\n")}`);
      used += sectionUsed;
    }
  }

  const omitted = total - included;
  let text = outSections.join("\n\n");
  if (omitted > 0) {
    const footer = footerFor(omitted);
    if (text.length + footer.length <= maxChars) text += footer;
  }
  return { text, total, included, omitted, skippedLegacy, counts };
}

function toEntry(page: NotionPage): NotionMemoryEntry | undefined {
  const props = page.properties ?? {};
  const title = textProp(props["名称"]).trim();
  const content = textProp(props["内容"]).trim();
  const text = content || title;
  if (!text) return undefined;
  const rawKind = selectProp(props["类型"]) || "memory";
  const kind: StoredMemoryKind = normalizeStoredKind(rawKind);
  return {
    pageId: page.id,
    id: textProp(props["ID"]).trim() || page.id,
    ...(title ? { title } : {}),
    text,
    kind,
    status: selectProp(props["状态"]) || "active",
    source: selectProp(props["来源"]),
    scope: selectProp(props["作用域"]),
    date: dateProp(props["时间"]),
    basis: textProp(props["依据"]) || undefined,
    keywords: textProp(props["关键词"]) || undefined,
  };
}

export class NotionMemory {
  private readonly token: string;
  private readonly dataSourceId: string;
  private readonly timeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly baseUrl: string;
  private readonly log?: (message: string) => void;
  private agents?: { http: HttpAgent; https: HttpsAgent };

  constructor(opts: NotionMemoryOptions) {
    this.token = opts.token;
    this.dataSourceId = opts.dataSourceId;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.baseUrl = (opts.baseUrl ?? API_BASE).replace(/\/+$/, "");
    this.log = opts.log;
  }

  /** keep-alive 连接池：不再每轮重新 TLS 握手（原来握手偶发 1.5s+）。 */
  private agent(secure: boolean): HttpAgent | HttpsAgent {
    if (!this.agents) {
      const options = { keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 4 };
      this.agents = { http: new HttpAgent(options), https: new HttpsAgent(options) };
    }
    return secure ? this.agents.https : this.agents.http;
  }

  /** 释放连接池（结束时调用；常驻进程不会用到）。 */
  close(): void {
    this.agents?.http.destroy();
    this.agents?.https.destroy();
    this.agents = undefined;
  }

  private send(method: string, pathname: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const url = new URL(`${this.baseUrl}/v1${pathname}`);
    const secure = url.protocol === "https:";
    const port = url.port || (secure ? 443 : 80);
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
    const headers: Record<string, string | number> = {
      Authorization: `Bearer ${this.token}`,
      "Notion-Version": NOTION_VERSION,
      Accept: "application/json",
    };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    const request = secure ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      let settled = false;
      let totalTimer: ReturnType<typeof setTimeout> | undefined;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      const clearTimers = () => {
        if (totalTimer) clearTimeout(totalTimer);
        if (connectTimer) clearTimeout(connectTimer);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimers();
        reject(error);
      };
      const req = request(
        { protocol: url.protocol, hostname: url.hostname, port, path: url.pathname + url.search, method, headers, agent: this.agent(secure) },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", fail);
          res.on("end", () => {
            if (settled) return;
            settled = true;
            clearTimers();
            const raw = Buffer.concat(chunks).toString("utf8");
            let json: unknown;
            try {
              json = raw ? JSON.parse(raw) : {};
            } catch {
              json = { message: raw.slice(0, 200) };
            }
            resolve({ status: res.statusCode ?? 0, json });
          });
        },
      );
      req.on("error", fail);
      connectTimer = setTimeout(() => {
        const error = new Error(`连接 ${url.host} 超时（${this.connectTimeoutMs}ms）`);
        error.name = "TimeoutError";
        req.destroy(error);
        fail(error);
      }, this.connectTimeoutMs);
      req.on("socket", (socket) => {
        const connected = () => {
          if (connectTimer) clearTimeout(connectTimer);
        };
        if (!socket.connecting) connected();
        else socket.once("connect", connected);
      });
      totalTimer = setTimeout(() => {
        const error = new Error(`${method} ${pathname} 超时（${this.timeoutMs}ms）`);
        error.name = "TimeoutError";
        req.destroy(error);
        fail(error);
      }, this.timeoutMs);
      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * 单次 API 调用。重试范围：
   *  - 429：保持原有退避（800ms × 次数）
   *  - 网络层异常（连接重置、建连/握手超时、fetch failed 一类）：300ms / 800ms，共 3 次尝试
   * 其它 HTTP 错误（400/401/404/5xx）不重试，直接抛给上层降级。
   */
  private async call<T>(method: string, pathname: string, body?: unknown): Promise<T> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        const { status, json } = await this.send(method, pathname, body);
        if (status === 429 && attempt < MAX_ATTEMPTS - 1) {
          const delay = 800 * (attempt + 1);
          this.log?.(`[notion] ${method} ${pathname} → 429 限流，${delay}ms 后重试（${attempt + 1}/${MAX_ATTEMPTS}）`);
          await sleep(delay);
          continue;
        }
        if (status < 200 || status >= 300) {
          const message = (json as { message?: string } | undefined)?.message ?? "";
          const error = new Error(`${method} ${pathname} → ${status} ${message}`.trim()) as Error & { status?: number };
          error.status = status;
          throw error;
        }
        return json as T;
      } catch (error) {
        const normalized = error instanceof Error ? error : new Error(String(error));
        lastError = normalized;
        const status = (normalized as Error & { status?: number }).status;
        if (status !== undefined) throw normalized; // HTTP 错误不重试
        if (!isRetryableNetworkError(normalized) || attempt >= MAX_ATTEMPTS - 1) throw normalized;
        const delay = RETRY_DELAYS_MS[attempt] ?? 800;
        this.log?.(`[notion] ${method} ${pathname} 网络错误（${describeError(normalized)}），${delay}ms 后重试（${attempt + 1}/${MAX_ATTEMPTS}）`);
        await sleep(delay);
      }
    }
    throw lastError ?? new Error(`${method} ${pathname} 重试耗尽`);
  }

  /** 全部 active 条目（含 legacy 无状态页；archived 排除；legacy profile 保留由上层跳过）。 */
  async listActive(): Promise<NotionMemoryEntry[]> {
    const out: NotionMemoryEntry[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.call<{ results?: NotionPage[]; has_more?: boolean; next_cursor?: string }>(
        "POST",
        `/data_sources/${this.dataSourceId}/query`,
        { page_size: PAGE_SIZE, ...(cursor ? { start_cursor: cursor } : {}) },
      );
      for (const item of page.results ?? []) {
        const entry = toEntry(item);
        if (entry && entry.status !== "archived") out.push(entry);
      }
      cursor = page.has_more ? page.next_cursor : undefined;
    } while (cursor);
    return out;
  }

  /** 按当前 active 条目构建书本式 `[记忆目录]`。 */
  buildToc(entries: NotionMemoryEntry[], opts?: BuildMemoryTocOptions): MemoryTocResult {
    return buildMemoryToc(entries, opts);
  }
}

/**
 * 长期记忆的读取缓存：内存（TTL）→ 磁盘快照 → 上层本地冻结归档。
 *
 * 约定：
 *  - TTL 内零请求；TTL 到点先刷新，刷新失败继续用旧数据（只标 stale，绝不清空）
 *  - 每次成功拉取都原子写 data/notion-memory-cache.json（不按时间过期，只被下次覆盖）
 *  - 进程重启后先用快照兜底，再按 TTL 正常刷新
 *  - memory-tools 写完记忆留下 dirty 标记（跨进程只能靠文件），下一轮无视 TTL 立即重拉
 */
export interface NotionMemorySnapshot {
  fetchedAt: number;
  entries: NotionMemoryEntry[];
}

export type NotionMemoryLevel = "network" | "cache" | "snapshot";

export interface NotionMemoryLoad {
  entries: NotionMemoryEntry[];
  /** 本轮数据来自哪一级：network=本轮现拉，cache=内存缓存，snapshot=磁盘快照 */
  level: NotionMemoryLevel;
  /** 条目原本的拉取时间（epoch ms） */
  fetchedAt: number;
  /** 本轮刷新失败、用的旧数据 */
  stale: boolean;
  /** 注入头文案，例如「Notion 快照（10:32 拉取，已过 2 小时），本轮刷新失败」 */
  label: string;
}

export interface NotionMemoryCacheOptions {
  memory: NotionMemory;
  snapshotFile: string;
  dirtyFile: string;
  /** 内存缓存有效期（毫秒，默认 300000 = 5 分钟） */
  ttlMs?: number;
  log?: (message: string) => void;
  /** 便于自测注入时钟 */
  now?: () => number;
}

const DEFAULT_TTL_MS = 300_000;

const pad2 = (value: number): string => String(value).padStart(2, "0");

/** 本地时间 HH:MM（只用于人看的注入文案） */
function clockOf(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 距今多久：刚刚 / N 分钟 / N 小时 / N 天 */
export function formatAge(ms: number, now = Date.now()): string {
  const diff = Math.max(0, now - ms);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时`;
  return `${Math.floor(diff / 86_400_000)} 天`;
}

export class NotionMemoryCache {
  private readonly memory: NotionMemory;
  private readonly snapshotFile: string;
  private readonly dirtyFile: string;
  private readonly ttlMs: number;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private entries?: NotionMemoryEntry[];
  private fetchedAt = 0;
  private source: "network" | "snapshot" = "network";
  private restored = false;
  private inflight?: Promise<NotionMemorySnapshot>;
  private failures = 0;

  constructor(opts: NotionMemoryCacheOptions) {
    this.memory = opts.memory;
    this.snapshotFile = opts.snapshotFile;
    this.dirtyFile = opts.dirtyFile;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
  }

  /** 每轮对话开头调用。TTL 内零请求；dirty 标记存在则无视 TTL 立即重拉。 */
  async load(): Promise<NotionMemoryLoad> {
    const now = this.now();
    const dirty = this.dirtyPresent();
    this.restore();

    if (!dirty && this.entries && now - this.fetchedAt < this.ttlMs) {
      return this.result(this.source === "snapshot" ? "snapshot" : "cache", false);
    }

    const reason = dirty
      ? "dirty 标记（记忆刚被写入）"
      : this.entries
        ? `缓存已过期（${clockOf(this.fetchedAt)} 拉取，已过 ${formatAge(this.fetchedAt, now)}）`
        : "首次拉取";
    const started = this.now();
    try {
      const snapshot = await this.refresh();
      const elapsed = this.now() - started;
      this.failures = 0;
      this.entries = snapshot.entries;
      this.fetchedAt = snapshot.fetchedAt;
      this.source = "network";
      this.log(`[memory] Notion 刷新成功：${snapshot.entries.length} 条 active（${reason}；耗时 ${elapsed}ms）`);
      return this.result("network", false);
    } catch (error) {
      this.failures++;
      const elapsed = this.now() - started;
      const detail = describeError(error);
      if (this.entries) {
        const level: NotionMemoryLevel = this.source === "snapshot" ? "snapshot" : "cache";
        this.log(
          `[memory] Notion 刷新失败（${detail}；耗时 ${elapsed}ms；第 ${this.failures} 次），继续用${level === "snapshot" ? "磁盘快照" : "内存缓存"}：` +
            `${clockOf(this.fetchedAt)} 拉取，已过 ${formatAge(this.fetchedAt, this.now())}，本轮标记 stale`,
        );
        return this.result(level, true);
      }
      this.log(`[memory] Notion 刷新失败（${detail}；耗时 ${elapsed}ms）且没有内存缓存/可用快照，降级到本地冻结归档`);
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /** 拉一次并原子落盘快照；并发调用共用一个请求。 */
  private async refresh(): Promise<NotionMemorySnapshot> {
    if (!this.inflight) {
      this.inflight = (async () => {
        const entries = await this.memory.listActive();
        const snapshot: NotionMemorySnapshot = { fetchedAt: this.now(), entries };
        this.writeSnapshot(snapshot);
        this.clearDirty();
        return snapshot;
      })();
      const clear = () => {
        this.inflight = undefined;
      };
      this.inflight.then(clear, clear);
    }
    return await this.inflight;
  }

  private result(level: NotionMemoryLevel, stale: boolean): NotionMemoryLoad {
    const clock = clockOf(this.fetchedAt);
    const age = formatAge(this.fetchedAt, this.now());
    const label =
      level === "network"
        ? `Notion 权威（${clock} 拉取）`
        : level === "cache"
          ? `Notion 缓存（${clock} 拉取，已过 ${age}）${stale ? "，本轮刷新失败" : ""}`
          : `Notion 快照（${clock} 拉取，已过 ${age}）${stale ? "，本轮刷新失败" : ""}`;
    return { entries: this.entries ?? [], level, fetchedAt: this.fetchedAt, stale, label };
  }

  /** 进程重启后的第一轮：先用磁盘快照把 entries 填上，后续照常按 TTL 刷新。 */
  private restore(): void {
    if (this.restored) return;
    this.restored = true;
    const snapshot = this.readSnapshot();
    if (!snapshot) return;
    this.entries = snapshot.entries;
    this.fetchedAt = snapshot.fetchedAt;
    this.source = "snapshot";
    this.log(
      `[memory] 已从磁盘快照恢复 ${snapshot.entries.length} 条（${clockOf(snapshot.fetchedAt)} 拉取，已过 ${formatAge(snapshot.fetchedAt, this.now())}）`,
    );
  }

  private readSnapshot(): NotionMemorySnapshot | undefined {
    if (!existsSync(this.snapshotFile)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(this.snapshotFile, "utf8")) as Partial<NotionMemorySnapshot>;
      if (typeof raw?.fetchedAt !== "number" || !Number.isFinite(raw.fetchedAt) || !Array.isArray(raw.entries)) {
        this.log(`[memory] 磁盘快照格式异常（${this.snapshotFile}），按不存在处理`);
        return undefined;
      }
      const entries = raw.entries.filter((entry): entry is NotionMemoryEntry => !!entry && typeof (entry as NotionMemoryEntry).text === "string");
      if (raw.entries.length > 0 && entries.length === 0) {
        this.log(`[memory] 磁盘快照内容损坏（${this.snapshotFile}），按不存在处理`);
        return undefined;
      }
      return { fetchedAt: raw.fetchedAt, entries };
    } catch (error) {
      this.log(`[memory] 磁盘快照读取失败（${describeError(error)}），按不存在处理`);
      return undefined;
    }
  }

  /** 先写 .tmp 再 rename：进程被杀也不会留下半个 JSON。 */
  private writeSnapshot(snapshot: NotionMemorySnapshot): void {
    try {
      mkdirSync(path.dirname(this.snapshotFile), { recursive: true });
      const tmp = `${this.snapshotFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
      renameSync(tmp, this.snapshotFile);
    } catch (error) {
      this.log(`[memory] 磁盘快照写入失败（${describeError(error)}）：${this.snapshotFile}`);
    }
  }

  private dirtyPresent(): boolean {
    try {
      return existsSync(this.dirtyFile);
    } catch {
      return false;
    }
  }

  private clearDirty(): void {
    try {
      if (existsSync(this.dirtyFile)) unlinkSync(this.dirtyFile);
    } catch (error) {
      this.log(`[memory] dirty 标记清理失败（${describeError(error)}）：${this.dirtyFile}`);
    }
  }
}
