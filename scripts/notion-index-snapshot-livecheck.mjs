/**
 * 「记忆目录」真机核对：默认只读；--apply <分类> 或 --apply-all 同步属性及正文索引。
 *
 * 步骤：
 *  1) 查询 Memory 库的当前条目，生成每个分类的链接索引；
 *  2) 对比目录页属性及自动同步的正文，保留其他正文；
 *  3) 写入模式下只更新有差异的分类，并回读正文确认。
 *
 * 凭据与 id 全部来自运行时：NOTION_TOKEN 优先，其次 ~/.pi/agent/auth.json 的 notion.key；
 * Memory data source 取 NOTION_MEMORY_DS / config.json notion.dataSourceId；
 * 索引表 data source 取 NOTION_INDEX_DS / 代码里的默认值。
 *
 * 用法：
 *   node scripts/notion-index-snapshot-livecheck.mjs                 # 只读
 *   node scripts/notion-index-snapshot-livecheck.mjs --apply project # 真有差异时写这一行
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";
const DEFAULT_INDEX_DATA_SOURCE_ID = "413b4619-9bae-80ee-bde0-000bb0ba7fb0";

function authKey() {
  const fromEnv = (process.env.NOTION_TOKEN ?? "").trim();
  if (fromEnv) return fromEnv;
  try {
    const authPath = path.join(process.env.USERPROFILE ?? os.homedir(), ".pi", "agent", "auth.json");
    const auth = JSON.parse(fs.readFileSync(authPath, "utf8"));
    return String(auth.notion?.key ?? "").trim();
  } catch {
    return "";
  }
}

function configValue(key) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config.json"), "utf8"));
    return String(config.notion?.[key] ?? "").trim();
  } catch {
    return "";
  }
}

const TOKEN = authKey();
const MEMORY_DS = (process.env.NOTION_MEMORY_DS ?? "").trim() || configValue("dataSourceId");
const INDEX_DS =
  (process.env.NOTION_INDEX_DS ?? "").trim() || configValue("indexDataSourceId") || DEFAULT_INDEX_DATA_SOURCE_ID;

if (!TOKEN) {
  console.error("FAIL 拿不到 NOTION_TOKEN（环境变量与 ~/.pi/agent/auth.json 都没有 notion.key）");
  process.exit(1);
}
if (!MEMORY_DS) {
  console.error("FAIL 拿不到 Memory data source id（NOTION_MEMORY_DS / config.json notion.dataSourceId）");
  process.exit(1);
}
// memory-tools 在模块加载时读环境变量：先注入，再 import
process.env.NOTION_TOKEN = TOKEN;
process.env.NOTION_MEMORY_DS = MEMORY_DS;
process.env.NOTION_INDEX_DS = INDEX_DS;
process.env.PI_USER_ID = process.env.PI_USER_ID ?? "livecheck";

const applyIndex = process.argv.indexOf("--apply");
const applyKind = applyIndex >= 0 ? String(process.argv[applyIndex + 1] ?? "").trim() : "";
const applyAll = process.argv.includes("--apply-all");
if (applyIndex >= 0 && (!applyKind || applyKind.startsWith("--"))) {
  console.error("FAIL --apply 必须跟一个分类名（memory/taste/project/profile/context）");
  process.exit(1);
}

async function call(method, apiPath, body) {
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  };
  let res = await fetch(NOTION_API + apiPath, { ...init, signal: AbortSignal.timeout(15000) });
  for (let retry = 0; res.status === 429 && retry < 2; retry++) {
    const wait = Math.min(10, Math.max(1, Number(res.headers.get("retry-after")) || 1));
    await res.body?.cancel();
    await new Promise(resolve => setTimeout(resolve, wait * 1000));
    res = await fetch(NOTION_API + apiPath, { ...init, signal: AbortSignal.timeout(15000) });
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${apiPath} → ${res.status} ${json.message ?? ""}`.trim());
  return json;
}

function plain(rt) {
  if (!Array.isArray(rt)) return "";
  return rt.map((x) => x?.plain_text ?? x?.text?.content ?? "").join("");
}

function textProp(value) {
  if (!value) return "";
  return plain(value.title) || plain(value.rich_text);
}

function selectProp(value) {
  return value?.select?.name ?? "";
}

async function queryAll(dataSourceId) {
  const out = [];
  let cursor;
  do {
    const page = await call("POST", `/data_sources/${dataSourceId}/query`, {
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    out.push(...(page.results ?? []));
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);
  return out;
}

/** Memory 库一行 → 与 memory-tools.toEntry 同字段。 */
function toEntry(row) {
  const props = row.properties ?? {};
  return {
    pageId: row.id,
    id: textProp(props["ID"]) || row.id,
    text: textProp(props["内容"]) || textProp(props["名称"]),
    title: textProp(props["名称"]) || textProp(props["内容"]).slice(0, 48),
    kind: selectProp(props["类型"]) || "memory",
    status: selectProp(props["状态"]) || "active",
    keywords: textProp(props["关键词"]).trim() || undefined,
  };
}

/** 索引表一行 → 名称/内容/关键词/分组（与 memory-tools.toIndexRow 同规则）。 */
function toIndexRow(row) {
  const props = row.properties ?? {};
  return {
    pageId: row.id,
    group: selectProp(props["分组"]).trim(),
    title: ["名称", "清单"].map((name) => textProp(props[name]).trim()).find(Boolean) ?? "",
    titleProp: props["名称"] !== undefined ? "名称" : "清单",
    content: textProp(props["内容"]).trim(),
    keywords: textProp(props["关键词"]).trim(),
  };
}

async function indexParagraphs(pageId, heading) {
  const blocks = [];
  let cursor;
  do {
    const page = await call("GET", `/blocks/${pageId}/children?page_size=100${cursor ? "&start_cursor=" + encodeURIComponent(cursor) : ""}`);
    blocks.push(...page.results.filter(block => block.type === "paragraph" && plain(block.paragraph.rich_text).startsWith(heading + "\n")));
    cursor = page.next_cursor;
  } while (cursor);
  return blocks;
}

function desiredParagraphs(entries, heading) {
  const rich = (content, url) => ({ type: "text", text: { content, ...(url ? { link: { url } } : {}) } });
  const rows = entries.map(entry => {
    const title = entry.title.replace(/\s+/g, " ").trim();
    const tags = (entry.keywords ?? "").split(/[｜,，/、]/).map(word => word.trim().replace(/\s+/g, " ")).filter(Boolean).slice(0, 5);
    const label = [title, tags.join("、"), `ID ${entry.id}`].filter(Boolean).join(" · ");
    return rich(`• ${label}\n`, `https://www.notion.so/${entry.pageId.replace(/-/g, "")}`);
  });
  if (rows.length === 0) rows.push(rich("当前没有有效记忆。"));
  const paragraphs = [];
  for (let start = 0; start < rows.length; start += 40) {
    paragraphs.push([rich(heading + "\n"), ...rows.slice(start, start + 40)]);
  }
  return paragraphs;
}

function sameParagraph(previous, expected) {
  const fields = list => list.map(item => [item.text?.content, item.text?.link?.url ?? null]);
  return JSON.stringify(fields(previous)) === JSON.stringify(fields(expected));
}

async function syncParagraphs(pageId, existing, desired) {
  for (let i = 0; i < Math.min(existing.length, desired.length); i++) {
    if (sameParagraph(existing[i].paragraph.rich_text, desired[i])) continue;
    await call("PATCH", `/blocks/${existing[i].id}`, { paragraph: { rich_text: desired[i] } });
  }
  const newParagraphs = desired.slice(existing.length);
  for (let i = 0; i < newParagraphs.length; i += 100) {
    await call("PATCH", `/blocks/${pageId}/children`, {
      children: newParagraphs.slice(i, i + 100).map(rich_text => ({ type: "paragraph", paragraph: { rich_text } })),
    });
  }
  for (const obsolete of existing.slice(desired.length)) {
    await call("PATCH", `/blocks/${obsolete.id}`, { in_trash: true });
  }
}

async function main() {
  const tools = await import(pathToFileURL(path.join(REPO_ROOT, "workspace/.pi/extensions/memory-tools.ts")).href);
  const { buildIndexRowText, INDEX_BODY_HEADING } = tools;
  const [memoryRows, directoryRows] = await Promise.all([queryAll(MEMORY_DS), queryAll(INDEX_DS)]);
  const entries = memoryRows.map(toEntry).filter(entry => entry.status !== "archived" && entry.text);
  const indexRows = directoryRows.map(toIndexRow);
  const kinds = ["memory", "taste", "project", "profile", "context"];
  const mode = applyAll ? "APPLY（全部有差异的分类）" : applyKind ? `APPLY（${applyKind}）` : "dry-run（只读）";
  console.log(`记忆目录 ${mode}，Memory 共 ${entries.length} 条 active`);

  const plans = [];
  for (const kind of kinds) {
    const matches = indexRows.filter(row => row.group === kind);
    const group = entries.filter(entry => entry.kind === kind).sort((a, b) => a.pageId.localeCompare(b.pageId));
    if (matches.length !== 1) {
      if (group.length || matches.length) console.log(`SKIP ${kind}：目录分组匹配到 ${matches.length} 行，需要恰好一行。`);
      continue;
    }
    const row = matches[0];
    const next = buildIndexRowText(kind, { count: group.length }, row);
    const blocks = await indexParagraphs(row.pageId, INDEX_BODY_HEADING);
    const paragraphs = desiredParagraphs(group, INDEX_BODY_HEADING);
    const fieldsChanged = next.title !== row.title || next.content !== row.content;
    const bodyChanged = blocks.length !== paragraphs.length || blocks.some((block, i) => !sameParagraph(block.paragraph.rich_text, paragraphs[i]));
    if (fieldsChanged || bodyChanged) plans.push({ kind, row, next, blocks, paragraphs, fieldsChanged, bodyChanged });
    console.log(`${kind} · ${group.length} 条 · ${fieldsChanged ? "属性待同步" : "属性一致"} · ${bodyChanged ? "正文待同步" : "正文一致"}`);
  }

  if (!applyKind && !applyAll) {
    console.log(plans.length ? `待更新分类：${plans.map(plan => plan.kind).join("、")}（--apply-all 写入）` : "全部一致，本轮未写入。");
    return;
  }
  const selected = plans.filter(plan => applyAll || plan.kind === applyKind);
  if (!selected.length) console.log("没有待更新差异，本轮未写入。");
  for (const plan of selected) {
    if (plan.bodyChanged) await syncParagraphs(plan.row.pageId, plan.blocks, plan.paragraphs);
    if (plan.fieldsChanged && await tools.syncIndexRow(plan.kind, true) === "skipped") {
      throw new Error(`${plan.kind} 属性同步被跳过，请重新对账。`);
    }
    const verified = await indexParagraphs(plan.row.pageId, INDEX_BODY_HEADING);
    if (verified.length !== plan.paragraphs.length ||
        verified.some((block, i) => !sameParagraph(block.paragraph.rich_text, plan.paragraphs[i]))) {
      throw new Error(`${plan.kind} 正文回读与预期不一致。`);
    }
    console.log(`${plan.kind} 已同步并回读验证（${verified.length} 段正文）。`);
  }
}

/**
 * 磁盘快照真机演练：只传 indexDirtyFile（和 main.ts 一样），快照路径由代码自己推导。
 *  1) 真机拉一次索引表 → 快照落盘 data/notion-memory-index.snapshot.json；
 *  2) 换一个打不通的 baseUrl 再读 → 应降级到这份快照，而不是空串。
 */
async function snapshotDrill() {
  const { NotionMemory } = await import(pathToFileURL(path.join(REPO_ROOT, "src/notion-memory.ts")).href);
  const dirtyFile = path.join(REPO_ROOT, "data", "notion-memory-index.dirty");
  const expected = path.join(REPO_ROOT, "data", "notion-memory-index.snapshot.json");
  const logs = [];
  const shared = { token: TOKEN, dataSourceId: MEMORY_DS, indexDataSourceId: INDEX_DS, indexDirtyFile: dirtyFile, log: (line) => logs.push(line) };

  console.log(`indexDirtyFile：${dirtyFile}`);
  console.log(`推导出的快照路径：${expected}\n`);

  const live = new NotionMemory({ ...shared, timeoutMs: 8000 });
  const text = await live.indexText();
  live.close();
  console.log(`1) 真机拉取目录：${text.length} 字，${text.split("\n").length} 行`);
  for (const line of logs) console.log(`   log| ${line}`);
  if (!fs.existsSync(expected)) {
    console.log(`FAIL 快照没有落盘：${expected}`);
    return;
  }
  const snapshot = JSON.parse(fs.readFileSync(expected, "utf8"));
  console.log(`   快照已落盘：${expected}`);
  console.log(`   fetchedAt=${snapshot.fetchedAt}（${new Date(snapshot.fetchedAt).toISOString()}）text=${snapshot.text.length} 字`);
  console.log(`   .tmp 残留：${fs.existsSync(`${expected}.tmp`)}`);
  console.log(`   快照文本与刚拉的一致：${snapshot.text === text}`);

  logs.length = 0;
  const offline = new NotionMemory({ ...shared, baseUrl: "http://127.0.0.1:9", timeoutMs: 1500, connectTimeoutMs: 1000 });
  const fallback = await offline.indexText();
  offline.close();
  console.log(`\n2) 网络打不通时读目录：${fallback.length} 字`);
  for (const line of logs) console.log(`   log| ${line}`);
  console.log(`   降级到快照且内容一致：${fallback === snapshot.text}`);
  console.log(`   不是空串：${fallback.length > 0}`);
}

if (process.argv.includes("--snapshot")) {
  await snapshotDrill();
} else {
  await main();
}
