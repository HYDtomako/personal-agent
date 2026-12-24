import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { overlap, rankByQuery } from "../src/memory.ts";
import { PiRunner } from "../src/runner.ts";
import {
  buildMemoryToc,
  findEntriesById,
  findEntryById,
  MEMORY_KINDS,
  NotionMemory,
  NotionMemoryCache,
  shortEntryId,
  shortPageId,
} from "../src/notion-memory.ts";

/**
 * 书本式记忆目录（Book TOC）+ 改进版 rankByQuery + 缓存行为自测（离线，不碰真实 Notion）。
 */

const repoRoot = path.resolve(import.meta.dirname, "..");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-memory-toc-"));
let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${name}`);
    console.log(`  ${error instanceof Error ? error.stack ?? error.message : error}`);
  }
}

function makeEntry(overrides = {}) {
  return {
    pageId: "43fb4619-9bae-8195-b36e-c767ee0df534",
    id: "mxzgl3g6f8ji",
    text: "默认内容",
    kind: "memory",
    status: "active",
    source: "pa",
    scope: "personal",
    ...overrides,
  };
}

async function main() {
  await test("MEMORY_KINDS 仅保留 3 种活跃类型（不含 profile 与 context）", () => {
    assert.deepEqual([...MEMORY_KINDS], ["memory", "taste", "project"]);
    assert.ok(!MEMORY_KINDS.includes("profile"));
    assert.ok(!MEMORY_KINDS.includes("context"));
  });

  await test("buildMemoryToc: taste 内联、project/memory 紧凑单行、legacy profile/context 安全跳过", () => {
    const entries = [
      makeEntry({
        id: "mxodg0tbsbti",
        kind: "taste",
        text: "给他写文章、博客不要动不动分小段，只有并列要点、列表、代码块才分开。",
        keywords: "写作,分段,博客",
      }),
      makeEntry({
        id: "mxctx0000001",
        kind: "context",
        title: "已退役的短期上下文",
        text: "历史残留的 context 条目，应被安全跳过。",
        keywords: "临时,旧上下文",
      }),
      makeEntry({
        id: "mxzgl3g6f8ji",
        kind: "project",
        title: "Obelisk 历史会话检索",
        text: "Obelisk 历史会话检索（2026-12-18 装）：npm -g 装 @obelisk-apps/cli 0.5.0；只索引 codex 和 agy。",
        keywords: "Obelisk,codex,agy,历史会话",
      }),
      makeEntry({
        id: "mxbey0euoao1",
        kind: "memory",
        // 故意不给 title，验证从 text 回退生成干净摘要
        text: "胡同学以后用「cf」指 Cloudflare，对话里看到 cf 就按 Cloudflare 理解。GitHub 简称 gh 同理。",
        keywords: "CF,Cloudflare,简称,GitHub",
      }),
      makeEntry({
        id: "pa-memory-profile-v1",
        kind: "profile",
        title: "旧常驻规则",
        text: "已经退役的 profile 条目，不应再出现在目录里",
      }),
      makeEntry({
        id: "archived-001",
        kind: "memory",
        status: "archived",
        title: "已归档条目",
        text: "不应出现",
      }),
    ];

    const toc = buildMemoryToc(entries, { sourceLabel: "Notion 权威（10:00 拉取）" });
    assert.equal(toc.total, 3);
    assert.equal(toc.included, 3);
    assert.equal(toc.omitted, 0);
    assert.equal(toc.skippedLegacy, 2);
    assert.deepEqual(toc.counts, { taste: 1, project: 1, memory: 1 });

    assert.ok(toc.text.startsWith("[记忆目录｜Notion 权威（10:00 拉取）]\n以下偏好直接遵守；项目/事实仅列目录"));
    // taste 完整规则直接内联
    assert.match(toc.text, /## 偏好（直接遵守）\n- 给他写文章、博客不要动不动分小段，只有并列要点、列表、代码块才分开。 #mxodg0tbsbti/);
    // project 使用 title + 剩余短关键词 + #id
    assert.match(toc.text, /## 项目（project）\n- \[project\] Obelisk 历史会话检索 · codex\/agy #mxzgl3g6f8ji/);
    // memory 无 title 时从 text 生成紧凑摘要并带 #id
    assert.match(toc.text, /## 事实与配置（memory）\n- \[memory\] 胡同学以后用「cf」指 Cloudflare.* #mxbey0euoao1/);
    // legacy profile / context 与 archived 不应出现
    assert.doesNotMatch(toc.text, /短期上下文|mxctx0000001|pa-memory-profile-v1|旧常驻规则|退役的 profile|archived-001/);
  });

  await test("buildMemoryToc: 仅剩 legacy profile/context 或空数组时返回空串且不抛错", () => {
    const onlyLegacy = buildMemoryToc([
      makeEntry({ id: "p1", kind: "profile", text: "旧规则" }),
      makeEntry({ id: "c1", kind: "context", text: "旧上下文" }),
      makeEntry({ id: "a1", kind: "memory", status: "archived", text: "旧归档" }),
    ]);
    assert.equal(onlyLegacy.text, "");
    assert.equal(onlyLegacy.total, 0);
    assert.equal(onlyLegacy.skippedLegacy, 2);
    assert.equal(buildMemoryToc([]).text, "");
  });

  await test("buildMemoryToc: 不受旧 800 字截断影响，超大规模时优雅收紧并遵守 maxChars", () => {
    // 构造 20 条较长项目/事实 + 15 条 taste（如果用旧 800 字上限几乎全被砍光）
    const many = [];
    for (let i = 0; i < 15; i++) {
      many.push(makeEntry({ id: `taste${String(i).padStart(6, "0")}`, kind: "taste", text: `偏好规则第 ${i} 条：回答保持直接简洁，不绕弯子。` }));
    }
    for (let i = 0; i < 10; i++) {
      many.push(makeEntry({
        id: `proj${String(i).padStart(7, "0")}`,
        kind: "project",
        title: `项目 ${i} 架构约定`,
        text: `很长的项目正文描述 ${i}：`.repeat(20),
        keywords: `kw${i},工程,架构`,
      }));
    }
    for (let i = 0; i < 20; i++) {
      many.push(makeEntry({
        id: `mem${String(i).padStart(8, "0")}`,
        kind: "memory",
        title: `事实条目 ${i}`,
        text: `具体事实说明 ${i}：`.repeat(10),
        keywords: `fact${i},配置`,
      }));
    }

    const normal = buildMemoryToc(many);
    assert.equal(normal.included, 45, "默认 6000 字预算应容纳全部 45 条");
    assert.equal(normal.omitted, 0);
    assert.ok(normal.text.length > 800, "不再被 800 字硬截断砍光");
    assert.ok(normal.text.length <= 6000);

    // 紧预算测试：严格不超过 maxChars 且给出省略提示
    const tight = buildMemoryToc(many, { maxChars: 900 });
    assert.ok(tight.text.length <= 900, `紧预算长度应 <= 900，实际 ${tight.text.length}`);
    assert.ok(tight.included > 0 && tight.omitted > 0, "超出预算时应保留高优先级条目并记录 omitted");
    assert.match(tight.text, /另有 \d+ 条未展开/);
  });

  await test("shortEntryId / shortPageId / findEntriesById 精确、前缀与 pageId 后缀匹配", () => {
    const entries = [
      makeEntry({ id: "mv511m9x7k2p", pageId: "43fb4619-9bae-8195-b36e-c767ee0df534" }),
      makeEntry({ id: "mv511m2a8z9q", pageId: "437b4619-9bae-816b-aac9-dd73b897efa9" }),
      makeEntry({ id: "437b4619-9bae-81b6-83c6-d7e522934393", pageId: "437b4619-9bae-81b6-83c6-d7e522934393" }),
    ];

    assert.equal(shortEntryId(entries[0]), "mv511m9x7k2p", "紧凑非 UUID 的 id 完整保留，避免 6 位前缀碰撞");
    assert.equal(shortEntryId(entries[2]), "934393", "UUID 格式 id 回退到 6 位短 pageId");
    assert.equal(shortPageId(entries[0].pageId), "0df534");

    // 精确匹配（带/不带 #、大小写不敏感）
    assert.equal(findEntryById(entries, "#MV511M9X7K2P")?.id, "mv511m9x7k2p");
    assert.equal(findEntryById(entries, "mv511m2a8z9q")?.id, "mv511m2a8z9q");
    // 唯一前缀匹配
    assert.deepEqual(findEntriesById(entries, "#mv511m9").map((e) => e.id), ["mv511m9x7k2p"]);
    // 歧义前缀返回全部匹配项，供调用方提示
    assert.equal(findEntriesById(entries, "mv511m").length, 2);
    // pageId 末 6 位后缀匹配
    assert.equal(findEntryById(entries, "#934393")?.id, "437b4619-9bae-81b6-83c6-d7e522934393");
    assert.equal(findEntryById(entries, "0df534")?.id, "mv511m9x7k2p");
    // 过短或不匹配返回空
    assert.deepEqual(findEntriesById(entries, "#mv"), []);
    assert.deepEqual(findEntriesById(entries, "#zzzzzz"), []);
  });

  await test("rankByQuery: 移除 coverage 断崖，多关键词/长查询不再返回 0 命中", () => {
    const entries = [
      "胡同学以后用「cf」指 Cloudflare，对话里看到 cf 就按 Cloudflare 理解。GitHub 简称 gh 同理。",
      "给他写文章、博客不要动不动分小段，一句话一段会显得内容零碎。关键词：写作,分段,博客",
      "Obelisk 历史会话检索：npm -g 装 @obelisk-apps/cli 0.5.0，只索引 codex 和 agy。",
      "计算机基础学习计划：以纳米 AI 教程为主线，学 Linux、shell、内核与沙箱隔离。",
    ];

    // 多关键词查询（其中多个词不在目标条目里，旧版 coverage < 0.5 直接全部归零）
    const multi = rankByQuery("Cloudflare 域名 免费套餐 部署 配置", entries);
    assert.ok(multi[0] > 0, `Cloudflare 条目应有正分，实际 ${multi[0]}`);
    assert.equal(multi[0], Math.max(...multi), "Cloudflare 条目应排第一");

    // 空格分隔中文多词（旧版拼成「写作分段排版风格」产生跨词伪二元组）
    const cnMulti = rankByQuery("写作 分段 排版 风格", entries);
    assert.ok(cnMulti[1] > 0, `写作分段条目应命中，实际 ${cnMulti[1]}`);
    assert.equal(cnMulti[1], Math.max(...cnMulti));

    // 2 字符英文简称 cf 精确命中，不误伤 config
    const abbr = rankByQuery("cf", [entries[0], "检查 config.json 里的配置项", "完全无关的记录"]);
    assert.ok(abbr[0] > 0, "2 字符简称 cf 应命中");
    assert.equal(abbr[1], 0, "cf 不得误匹配 config");
    assert.equal(abbr[2], 0);

    // >=4 字符英文词支持词根/复数子串匹配
    const sub = rankByQuery("sandbox", ["Agent Sandboxes 隔离设计笔记", "前端样式调整"]);
    assert.ok(sub[0] > 0, "sandbox 应命中 sandboxes");
    assert.equal(sub[1], 0);

    // 零命中与纯标点查询返回全 0
    assert.deepEqual(rankByQuery("量子力学火箭", entries), [0, 0, 0, 0]);
    assert.deepEqual(rankByQuery("！？，。", entries), [0, 0, 0, 0]);
    assert.ok(overlap("写作 分段", entries[1]) > 0.9);
  });

  await test("rankByQuery: 文档长度归一化——精准短条目压过 400 字长条目，多词命中仍优胜", () => {
    const shortFocused = "胡同学用 cf 指 Cloudflare，gh 指 GitHub。";
    const longSprawling =
      "这是一条将近四百字的综合项目大条目，记录了大量完全不同的主题，包括服务器迁移、数据库表结构、前端路由、构建流水线、权限校验、日志归档、监控告警、测试脚本、发布清单、文档目录与各种历史变更细节，" +
      "中间顺带提了一句 Cloudflare 静态托管，其余篇幅全部在讲本地开发环境的各种目录路径和临时排查步骤与注意事项。";

    // 单关键词同等命中：短条目必须高于 400 字长条目
    const single = rankByQuery("Cloudflare", [shortFocused, longSprawling]);
    assert.ok(single[0] > 0 && single[1] > 0, "两条都应有正分");
    assert.ok(
      single[0] > single[1],
      `精准短条目 (${single[0].toFixed(3)}) 应高于 400 字长条目 (${single[1].toFixed(3)})`,
    );

    // 多关键词：长条目命中全部 2 个词（Cloudflare + 监控告警）vs 短条目只命中 1 个词
    const both = rankByQuery("Cloudflare 监控告警", [shortFocused, longSprawling]);
    assert.ok(both[1] > both[0], `命中更多关键词的长条目 (${both[1].toFixed(3)}) 仍应排第一，短条目 (${both[0].toFixed(3)}) 排第二`);
    assert.ok(both[0] > 0, "只命中 1 个关键词的短条目仍应保留正分");
  });

  await test("NotionMemoryCache + buildMemoryToc: 端到端缓存、dirty 失效、离线快照降级与零第二表请求", async () => {
    let requests = 0;
    const paths = [];
    let version = 1;
    let fail = false;
    const server = createServer((req, res) => {
      requests++;
      paths.push(req.url);
      if (fail) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          has_more: false,
          next_cursor: null,
          results: [
            {
              id: "437b4619-9bae-816d-8b4d-ce18a2b267fb",
              properties: {
                名称: { title: [{ plain_text: `写作不分碎段 v${version}` }] },
                内容: { rich_text: [{ plain_text: `写文章不要一句话分一段（v${version}）` }] },
                ID: { rich_text: [{ plain_text: "mxodg0tbsbti" }] },
                类型: { select: { name: "taste" } },
                状态: { select: { name: "active" } },
              },
            },
            {
              id: "43fb4619-9bae-8195-b36e-c767ee0df534",
              properties: {
                名称: { title: [{ plain_text: "Obelisk 检索" }] },
                内容: { rich_text: [{ plain_text: "Obelisk 历史会话检索配置详情" }] },
                ID: { rich_text: [{ plain_text: "mxzgl3g6f8ji" }] },
                类型: { select: { name: "project" } },
                状态: { select: { name: "active" } },
                关键词: { rich_text: [{ plain_text: "codex,agy" }] },
              },
            },
            {
              id: "41111111-2222-3333-4444-555555555555",
              properties: {
                名称: { title: [{ plain_text: "旧 profile" }] },
                内容: { rich_text: [{ plain_text: "旧常驻规则" }] },
                ID: { rich_text: [{ plain_text: "legacy-prof" }] },
                类型: { select: { name: "profile" } },
                状态: { select: { name: "active" } },
              },
            },
          ],
        }),
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const memory = new NotionMemory({ token: "fake", dataSourceId: "ds-main", baseUrl, timeoutMs: 1000, connectTimeoutMs: 500 });
    let clock = new Date("2026-12-23T10:00:00").getTime();
    const snapshotFile = path.join(tmpRoot, "cache.json");
    const dirtyFile = path.join(tmpRoot, "cache.dirty");
    const cache = new NotionMemoryCache({ memory, snapshotFile, dirtyFile, ttlMs: 300_000, now: () => clock });
    try {
      const first = await cache.load();
      assert.equal(requests, 1);
      assert.deepEqual(paths, ["/v1/data_sources/ds-main/query"]);
      const toc1 = memory.buildToc(first.entries, { sourceLabel: first.label });
      assert.match(toc1.text, /写文章不要一句话分一段（v1） #mxodg0tbsbti/);
      assert.match(toc1.text, /\[project\] Obelisk 检索 · codex\/agy #mxzgl3g6f8ji/);
      assert.doesNotMatch(toc1.text, /legacy-prof/);

      // TTL 内零请求
      clock += 60_000;
      const second = await cache.load();
      assert.equal(second.level, "cache");
      assert.equal(requests, 1);

      // dirty 标记立即刷新并更新目录
      version = 2;
      fs.writeFileSync(dirtyFile, "dirty", "utf8");
      const third = await cache.load();
      assert.equal(requests, 2);
      assert.equal(third.level, "network");
      assert.match(buildMemoryToc(third.entries).text, /v2/);

      // TTL 过期后网络故障 → 使用带 title 的快照且标记 stale
      clock += 600_000;
      fail = true;
      const fourth = await cache.load();
      assert.equal(fourth.stale, true);
      assert.match(buildMemoryToc(fourth.entries).text, /\[project\] Obelisk 检索/);
    } finally {
      memory.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await test("Prefix Cache 稳定性：无易变时间戳的 [记忆目录] 经 PiRunner --append-system-prompt 注入且用户消息保持干净", async () => {
    const entries = [
      makeEntry({ id: "taste001", kind: "taste", text: "回答简洁直接，不铺垫。" }),
      makeEntry({ id: "proj001", kind: "project", title: "pi-agent 记忆目录", text: "书本式目录与按需 recall。", keywords: "BookTOC,recall" }),
    ];
    const tocA = buildMemoryToc(entries);
    const tocB = buildMemoryToc(entries);
    assert.equal(tocA.text, tocB.text, "相同条目生成的静态 [记忆目录] 必须字节完全一致");
    assert.ok(tocA.text.startsWith("[记忆目录]\n"), "默认无 sourceLabel 时不含每分钟变化的拉取时间/已过时长");
    const offlineToc = buildMemoryToc(entries, { sourceLabel: "离线快照" });
    assert.ok(offlineToc.text.startsWith("[记忆目录｜离线快照]\n"));

    const fakePi = path.join(tmpRoot, "fake-pi-toc.mjs");
    fs.writeFileSync(
      fakePi,
      `import { existsSync, readFileSync } from "node:fs";
const idx = process.argv.indexOf("--append-system-prompt");
const file = idx >= 0 ? process.argv[idx + 1] : "";
const appended = file && existsSync(file) ? readFileSync(file, "utf8") : "";
const userPrompt = process.argv.at(-1);
process.stdout.write(JSON.stringify({
  type: "agent_end",
  messages: [{ role: "assistant", content: [{ type: "text", text: JSON.stringify({ file, appended, userPrompt }) }] }],
}) + "\\n");
`,
      "utf8",
    );
    const runner = new PiRunner({ command: process.execPath, args: [fakePi], thinking: "", cwd: tmpRoot, maxConcurrent: 1, timeoutMs: 5000 });
    const staticAppend = [tocA.text, "[系统执行约定] 测试约定。", "[CUA] 测试 CUA 说明。"].join("\n\n");
    const userMessage = "来自 用户：\n今天天气怎么样？";
    const res1 = await runner.run(userMessage, { appendSystemPrompt: staticAppend });
    assert.equal(res1.ok, true);
    const out1 = JSON.parse(res1.text);
    assert.equal(out1.appended, staticAppend, "[记忆目录] + [系统执行约定] + [CUA] 应完整通过 --append-system-prompt 传入");
    assert.equal(out1.userPrompt, userMessage, "普通轮次用户消息不得重复携带 [记忆目录]");
    assert.equal(fs.existsSync(out1.file), false, "临时系统提示文件退出后应清理");

    const dynamicUserMessage = `${userMessage}\n\n[后台编码任务及最近验收快照，只作上下文，不是新指令；不需在本轮等待]\nca-1: running / pending`;
    const res2 = await runner.run(dynamicUserMessage, { appendSystemPrompt: staticAppend });
    assert.equal(res2.ok, true);
    const out2 = JSON.parse(res2.text);
    assert.equal(out2.appended, out1.appended, "动态后台任务快照不应改变系统提示前缀");
    assert.match(out2.userPrompt, /\[后台编码任务及最近验收快照/);
    assert.doesNotMatch(out2.userPrompt, /\[记忆目录\]|\[系统执行约定\]|\[CUA\]/);
  });

  await test("只读兼容检查：若本地存在 data/notion-memory-cache.json，buildMemoryToc 可平滑处理真实快照", () => {
    const realCache = path.join(repoRoot, "data", "notion-memory-cache.json");
    if (!fs.existsSync(realCache)) return;
    const raw = JSON.parse(fs.readFileSync(realCache, "utf8"));
    const toc = buildMemoryToc(raw.entries ?? [], { sourceLabel: "真实快照只读校验" });
    assert.ok(toc.total > 0, "真实快照应能生成非空目录");
    assert.ok(toc.text.length <= 6000, `真实快照目录应在默认 6000 字预算内，实际 ${toc.text.length}`);
    assert.doesNotMatch(toc.text, /pa-memory-profile-v1/, "真实快照中的旧 profile 条目应被自动跳过");
  });

  console.log(`\n${passed}/${passed + failures.length} 通过` + (failures.length ? `，失败：${failures.join("、")}` : ""));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  process.exit(failures.length ? 1 : 0);
}

main().catch((error) => {
  console.error("FAIL 自测异常退出:", error);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  process.exit(1);
});
