import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { lstat, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

/**
 * 记忆：Pi 会话文件（短期） + 长期事实库（永久）。
 *
 * 短期记忆就是每个用户的一份 Pi 会话文件（memory/user-<id>.jsonl）。
 * 上下文变长时，压缩由 Pi CLI 在这份文件内部完成；这里不改名、不另起摘要、不把摘要注回提示词。
 * 用户明确开新对话时，resetSession 把当前文件改名挪进 archive/。主服务在轮次之间清理 CUA 临时图像。
 *
 * 长期事实库：JSONL，由 pi 的 remember/recall/forget 工具直接读写
 * （workspace/.pi/extensions/memory-tools.ts）——**文件路径与格式必须与扩展保持一致**，
 * 这里只负责"按相关性挑选、注入本次对话"和"条目超量时自动合并"。
 */

interface LtEntry {
  id: string;
  t: string;
  text: string;
}

export interface MemoryOptions {
  /** 记忆根目录（<仓库根>/memory） */
  dir: string;
  /** 每次注入的长期记忆字符上限 */
  maxInjectChars?: number;
  /** 注入的相关度门槛（query 二元组被条目覆盖的比例，0-1） */
  minRelevanceScore?: number;
  /** 跑一次纯文本 pi 调用（长期记忆合并用） */
  runText: (prompt: string) => Promise<string>;
  log: (...args: unknown[]) => void;
}

const DEFAULT_INJECT_CHARS = 800; // 每轮注入长期记忆的字符上限
const DEFAULT_MIN_RELEVANCE = 0.2; // 注入的相关度门槛：问题词组被条目覆盖的比例
const LT_MERGE_THRESHOLD = 60; // 超过此条数触发自动合并
const LT_MERGE_TARGET = 40; // 合并后目标条数
export const CUA_TOOL_PREFIX = "mcp__cua_driver__";
const SESSION_ARCHIVE_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.jsonl$/;

async function removeCuaImages(file: string): Promise<number> {
  const original = await lstat(file, { bigint: true });
  if (!original.isFile()) throw new Error("会话路径不是普通文件");
  const raw = await readFile(file, "utf8");
  const lines = raw.split("\n");
  let removed = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.includes(CUA_TOOL_PREFIX) || !line.includes('"image"')) continue;
    const record = JSON.parse(line);
    const message = record?.message;
    if (record?.type !== "message" || message?.role !== "toolResult" || typeof message.toolName !== "string"
        || !message.toolName.startsWith(CUA_TOOL_PREFIX) || !Array.isArray(message.content)) continue;
    const content = message.content.filter((part: { type?: string } | null) => part?.type !== "image");
    if (content.length === message.content.length) continue;
    removed += message.content.length - content.length;
    message.content = content.length ? content : [{ type: "text", text: "（本轮临时截图已清理。）" }];
    lines[index] = JSON.stringify(record) + (line.endsWith("\r") ? "\r" : "");
  }
  if (!removed) return 0;

  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", Number(original.mode & 0o777n));
  let replaced = false;
  try {
    try {
      await handle.writeFile(lines.join("\n"), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    const current = await lstat(file, { bigint: true });
    if (current.dev !== original.dev || current.ino !== original.ino || current.size !== original.size || current.mtimeNs !== original.mtimeNs) {
      throw new Error("会话文件正在变化，不能替换");
    }
    await rename(temporary, file);
    replaced = true;
    return removed;
  } finally {
    if (!replaced) await unlink(temporary).catch(() => {});
  }
}

export class MemoryStore {
  readonly archiveDir: string;
  private readonly longTermDir: string;
  private readonly opts: MemoryOptions;
  private readonly merging = new Set<string>();

  constructor(opts: MemoryOptions) {
    this.opts = opts;
    this.archiveDir = path.join(opts.dir, "archive");
    this.longTermDir = path.join(opts.dir, "long-term");
    mkdirSync(this.archiveDir, { recursive: true });
    mkdirSync(this.longTermDir, { recursive: true });
  }

  /** 该用户的 Pi 会话文件。不创建、不改名、不估计体积。压缩由 Pi 在这份文件内部完成。 */
  async sessionFor(userId: string): Promise<{ file: string }> {
    return { file: path.join(this.opts.dir, `user-${userId}.jsonl`) };
  }

  /** 调用方须等 Pi 退出并独占会话。启动时额外清理同一用户的归档。 */
  async clearSessionScreenshots(userId: string, includeArchives = false): Promise<boolean> {
    const { file } = await this.sessionFor(userId);
    const clean = async (target: string): Promise<boolean> => {
      try {
        const count = await removeCuaImages(target);
        if (count) this.opts.log(`[memory] 已清理 ${path.basename(target)} 中 ${count} 个 CUA 临时图片`);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && !existsSync(target)) return true;
        this.opts.log(`[memory] 无法清理 ${path.basename(target)} 中的 CUA 临时图片:`, error instanceof Error ? error.message : String(error));
        return false;
      }
    };
    const currentClean = await clean(file);
    if (includeArchives) {
      const prefix = `user-${userId}-`;
      try {
        for (const entry of await readdir(this.archiveDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.startsWith(prefix) && SESSION_ARCHIVE_STAMP.test(entry.name.slice(prefix.length))) {
            await clean(path.join(this.archiveDir, entry.name));
          }
        }
      } catch (error) {
        this.opts.log("[memory] 无法读取会话归档进行截图清理:", error instanceof Error ? error.message : String(error));
      }
    }
    return currentClean;
  }

  /**
   * 新对话：把当前会话文件改名挪进 archive/。
   * 不删除更早的归档，也不写摘要。当前文件不存在时直接返回。
   */
  resetSession(userId: string): void {
    const file = path.join(this.opts.dir, `user-${userId}.jsonl`);
    if (!existsSync(file)) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const archive = path.join(this.archiveDir, `user-${userId}-${stamp}.jsonl`);
    try {
      renameSync(file, archive);
      this.opts.log(`[memory] 新对话：当前会话已改名归档（${path.basename(archive)}）`);
    } catch (err) {
      this.opts.log("[memory] 归档会话失败:", err instanceof Error ? err.message : err);
    }
  }

  /**
   * 选本次要注入的长期记忆：相关度命中的条目（≥minRelevanceScore）。
   * 不设条数硬线，总字数封顶 maxInjectChars；装不下的按分数从低往高砍。
   */
  select(userId: string, query: string): { lines: string[]; total: number } {
    const entries = this.loadLt(userId);
    if (entries.length === 0) return { lines: [], total: 0 };
    const minScore = Math.max(this.opts.minRelevanceScore ?? DEFAULT_MIN_RELEVANCE, 0.15);
    const scores = rankByQuery(query, entries.map((e) => e.text));
    const top = scores.length ? Math.max(...scores) : 0;
    const cutoff = Math.max(minScore, top * 0.25);
    const picked =
      top < minScore
        ? []
        : entries
            .map((e, i) => ({ e, s: scores[i] ?? 0 }))
            .filter((x) => x.s >= cutoff)
            .sort((a, b) => b.s - a.s)
            .slice(0, 6)
            .map((x) => x.e);

    const maxChars = this.opts.maxInjectChars ?? DEFAULT_INJECT_CHARS;
    const lines: string[] = [];
    let used = 0;
    for (const e of picked) {
      const line = "- " + e.text;
      if (used + line.length > maxChars) break;
      lines.push(line);
      used += line.length;
    }
    return { lines, total: entries.length };
  }

  /** 长期记忆超量时自动合并（后台进行，不阻塞回复）。 */
  async mergeIfNeeded(userId: string): Promise<void> {
    if (this.merging.has(userId)) return;
    const entries = this.loadLt(userId);
    if (entries.length <= LT_MERGE_THRESHOLD) return;

    this.merging.add(userId);
    this.opts.log(`[memory] 长期记忆 ${entries.length} 条超过阈值，开始自动合并…`);
    try {
      const prompt =
        `以下是用户的长期记忆条目（JSON 数组）。请合并整理：\n` +
        `1. 合并重复或高度相关的条目，保留全部关键信息（日期、人名、偏好等具体值不能丢）\n` +
        `2. 删除明显过时或相互矛盾的内容（保留较新的）\n` +
        `3. 输出 JSON 数组，每项形如 {"text":"一句完整的话"}，条数控制在 ${LT_MERGE_TARGET} 条以内\n` +
        `只输出 JSON，不要解释、不要代码块标记。\n\n${JSON.stringify(entries.map((e) => e.text))}`;
      const out = await this.opts.runText(prompt);
      const cleaned = out.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
      const parsed = JSON.parse(cleaned) as Array<{ text?: string }>;
      const merged: LtEntry[] = parsed
        .map((x) => String(x?.text ?? "").trim())
        .filter(Boolean)
        .slice(0, LT_MERGE_TARGET)
        .map((t) => ({ id: newId(), t: new Date().toISOString(), text: t }));
      if (merged.length === 0) throw new Error("合并结果为空");
      this.saveLt(userId, merged);
      this.opts.log(`[memory] 合并完成：${entries.length} → ${merged.length} 条`);
    } catch (err) {
      this.opts.log("[memory] 合并失败，保留原记忆：", err instanceof Error ? err.message : err);
    } finally {
      this.merging.delete(userId);
    }
  }

  // ── 长期事实库（路径/格式与 memory-tools 扩展一致）──

  private ltFile(userId: string): string {
    // 文件名规则必须与 memory-tools 扩展一致（两边各自算路径，靠这条约定对齐）
    return path.join(this.longTermDir, `${userId.replace(/[^0-9A-Za-z_-]/g, "") || "unknown"}.jsonl`);
  }

  private loadLt(userId: string): LtEntry[] {
    try {
      const f = this.ltFile(userId);
      if (!existsSync(f)) return [];
      const out: LtEntry[] = [];
      for (const line of readFileSync(f, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as LtEntry;
          if (e?.text) out.push(e);
        } catch {
          /* 跳过坏行 */
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  private saveLt(userId: string, entries: LtEntry[]): void {
    writeFileSync(this.ltFile(userId), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  }
}

function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/** 查询用的中文停用词/虚词：去掉它们，避免“怎么/记住/的”造成假命中。 */
const QUERY_STOP_WORDS = [
  "之前", "现在", "以后", "以前", "为什么", "怎么", "什么", "如何", "哪里", "哪个",
  "这个", "那个", "这些", "那些", "可以", "需要", "应该", "已经", "还是", "或者",
  "而且", "但是", "因为", "所以", "如果", "然后", "一下", "一点", "一些",
  "让我", "让你", "记住", "记得", "告诉", "知道", "觉得", "认为", "时候", "地方", "方式", "办法",
  "我", "你", "他", "她", "它", "的", "了", "吗", "呢", "吧", "啊", "呀", "是", "这", "那", "个",
].sort((a, b) => b.length - a.length);

const EN_STOP_WORDS = new Set([
  "the", "is", "are", "was", "were", "be", "to", "of", "in", "on", "at", "for",
  "and", "or", "with", "an", "as", "by", "it", "this", "that", "from", "how",
  "what", "why", "where", "when", "can", "do", "does", "did",
]);

const MULTI_CHAR_STOP_WORDS = QUERY_STOP_WORDS.filter((w) => w.length >= 2);
const SINGLE_CHAR_STOP_WORDS = new Set(QUERY_STOP_WORDS.filter((w) => w.length === 1));
const SEGMENT_SPLIT_RE = /[\s，。：；、！？,.:;!?()（）【】\[\]"'“”‘’\-_/\\|·｜]+/;
const RUN_RE = /[a-z0-9]+|[\u3400-\u9fff\uf900-\ufaff]+/g;

interface SearchToken {
  kind: "ascii" | "cjk" | "cjk1";
  value: string;
}

interface TokenizedDoc {
  asciiTokens: Set<string>;
  asciiList: string[];
  cjkBigrams: Set<string>;
  cjkChars: Set<string>;
  docLen: number;
}

function splitCjkByStopWords(run: string): string[] {
  let text = run;
  for (const w of MULTI_CHAR_STOP_WORDS) {
    if (text.includes(w)) text = text.split(w).join(" ");
  }
  const chunks: string[] = [];
  for (const part of text.split(/\s+/)) {
    if (!part) continue;
    let buf = "";
    for (const ch of part) {
      if (SINGLE_CHAR_STOP_WORDS.has(ch)) {
        if (buf) {
          chunks.push(buf);
          buf = "";
        }
      } else {
        buf += ch;
      }
    }
    if (buf) chunks.push(buf);
  }
  return chunks;
}

function tokenizeQuery(query: string): SearchToken[] {
  const tokens: SearchToken[] = [];
  const seen = new Set<string>();
  const add = (kind: SearchToken["kind"], value: string) => {
    const key = `${kind}:${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    tokens.push({ kind, value });
  };
  const fallbackSingleCjk: string[] = [];

  for (const segment of query.toLowerCase().split(SEGMENT_SPLIT_RE)) {
    if (!segment) continue;
    for (const match of segment.matchAll(RUN_RE)) {
      const run = match[0];
      if (/^[a-z0-9]+$/.test(run)) {
        if (run.length >= 2 && !EN_STOP_WORDS.has(run)) add("ascii", run);
      } else {
        for (const sub of splitCjkByStopWords(run)) {
          if (sub.length >= 2) {
            for (let i = 0; i < sub.length - 1; i++) add("cjk", sub.slice(i, i + 2));
          } else if (sub.length === 1) {
            fallbackSingleCjk.push(sub);
          }
        }
      }
    }
  }
  if (tokens.length === 0) {
    for (const ch of fallbackSingleCjk) add("cjk1", ch);
  }
  return tokens;
}

function tokenizeDoc(entry: string): TokenizedDoc {
  const asciiTokens = new Set<string>();
  const cjkBigrams = new Set<string>();
  const cjkChars = new Set<string>();

  for (const segment of entry.toLowerCase().split(SEGMENT_SPLIT_RE)) {
    if (!segment) continue;
    for (const match of segment.matchAll(RUN_RE)) {
      const run = match[0];
      if (/^[a-z0-9]+$/.test(run)) {
        if (run.length >= 2 && !EN_STOP_WORDS.has(run)) asciiTokens.add(run);
      } else {
        for (const sub of splitCjkByStopWords(run)) {
          for (const ch of sub) cjkChars.add(ch);
          for (let i = 0; i < sub.length - 1; i++) cjkBigrams.add(sub.slice(i, i + 2));
        }
      }
    }
  }
  const asciiList = Array.from(asciiTokens);
  const docLen = Math.max(1, cjkBigrams.size + asciiTokens.size);
  return { asciiTokens, asciiList, cjkBigrams, cjkChars, docLen };
}

function matchesToken(token: SearchToken, doc: TokenizedDoc): boolean {
  if (token.kind === "cjk") return doc.cjkBigrams.has(token.value);
  if (token.kind === "cjk1") return doc.cjkChars.has(token.value);
  if (doc.asciiTokens.has(token.value)) return true;
  if (token.value.length >= 4) {
    for (const word of doc.asciiList) {
      if (word.includes(token.value)) return true;
    }
  }
  return false;
}

/** 关键词重叠度（查询词元被条目命中的比例，0-1）。 */
export function overlap(query: string, entry: string): number {
  const qTokens = tokenizeQuery(query);
  if (qTokens.length === 0) return 0;
  const doc = tokenizeDoc(entry);
  let hit = 0;
  for (const token of qTokens) if (matchesToken(token, doc)) hit++;
  return hit / qTokens.length;
}

/**
 * 对一组候选条目做 BM25 风格 IDF 加权 + 文档长度归一化打分（返回 0-1 分数数组）。
 *
 * 相比旧版二元组覆盖率门槛：
 *  - 移除 coverage >= 0.5 / 0.8 断崖，多关键词查询只命中部分词也能返回并按相关度排序
 *  - 中英文词元分开切分，不产生跨空格伪二元组，保留 2 字符英文简称（如 cf/gh/ca/pa/ui）与数字
 *  - 加入文档长度归一化，避免 400 字长条目仅靠词量压过精准短条目
 */
export function rankByQuery(query: string, entries: string[]): number[] {
  const qTokens = tokenizeQuery(query);
  if (qTokens.length === 0 || entries.length === 0) return entries.map(() => 0);

  const docs = entries.map(tokenizeDoc);
  const n = docs.length;
  const avgDocLen = Math.max(1, docs.reduce((sum, doc) => sum + doc.docLen, 0) / n);

  const weights = new Array<number>(qTokens.length).fill(0);
  let totalWeight = 0;
  for (let qi = 0; qi < qTokens.length; qi++) {
    const token = qTokens[qi];
    let df = 0;
    for (const doc of docs) {
      if (matchesToken(token, doc)) df++;
    }
    if (df > 0) {
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      weights[qi] = idf;
      totalWeight += idf;
    }
  }
  if (totalWeight === 0) return entries.map(() => 0);

  return docs.map((doc) => {
    let matchedWeight = 0;
    for (let qi = 0; qi < qTokens.length; qi++) {
      if (weights[qi] > 0 && matchesToken(qTokens[qi], doc)) {
        matchedWeight += weights[qi];
      }
    }
    if (matchedWeight === 0) return 0;
    const lenFactor = 1 / (1 + 0.25 * (doc.docLen / avgDocLen));
    return (matchedWeight / totalWeight) * lenFactor;
  });
}
