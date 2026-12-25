import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Notion 扩展 call() 重试自测。不打真实 Notion，只 mock 全局 fetch。
 *
 * 覆盖 remember/recall（memory-tools）和 notion_search/notion_read（notion-tools）：
 *  - 网络层错误重试 3 次，退避 300ms / 800ms（含 fetch failed、cause code、AbortError）
 *  - 第 3 次成功则不算失败
 *  - HTTP 500 / 401 / 其它非 429 不重试
 *  - 429 保持原退避：900 / 1800 / 2700ms，最多 4 次
 *  - 失败文案带上 error.cause 的 code 与 message
 */

process.env.NOTION_TOKEN = "selftest-token";
process.env.NOTION_MEMORY_DS = "ds-selftest";
process.env.NOTION_MEMORY_DB = "db-selftest";
process.env.PI_USER_ID = "notion-retry-selftest";

const root = path.resolve(import.meta.dirname, "..");

function loadTools(mod) {
  const tools = {};
  mod.default({
    registerTool(tool) {
      tools[tool.name] = tool;
    },
  });
  return tools;
}

const memoryMod = await import(pathToFileURL(path.join(root, "workspace/.pi/extensions/memory-tools.ts")).href);
const memoryTools = loadTools(memoryMod);
const { formatBasis, mergeBasis } = memoryMod;
const notionTools = loadTools(
  await import(pathToFileURL(path.join(root, "workspace/.pi/extensions/notion-tools.ts")).href),
);

const realNow = Date.now;
const realSetTimeout = globalThis.setTimeout;
let clock = realNow();
Date.now = () => clock;
const delays = [];
globalThis.setTimeout = (fn, ms, ...args) => {
  const n = typeof ms === "number" ? ms : 0;
  if (n > 0 && n < 10_000) {
    delays.push(n);
    clock += n;
    return realSetTimeout(fn, 0, ...args);
  }
  return realSetTimeout(fn, ms, ...args);
};

const watchdog = setTimeout(() => {
  console.error("FAIL 自测超时（30s）：重试可能没有收敛");
  process.exit(1);
}, 30_000);
watchdog.unref?.();

let fetchCount = 0;
let passed = 0;
const failures = [];

function beginCase() {
  delays.length = 0;
  fetchCount = 0;
  clock += 1_000;
}

function installFetch(impl) {
  globalThis.fetch = async (...args) => {
    fetchCount += 1;
    return impl(fetchCount, args);
  };
}

function fetchFailed() {
  const cause = new Error("read ECONNRESET");
  cause.code = "ECONNRESET";
  const error = new TypeError("fetch failed");
  error.cause = cause;
  return error;
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textOf(result) {
  return result.content.map((part) => part.text).join("\n");
}

async function test(name, fn) {
  beginCase();
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${name}`);
    console.log(`  ${error instanceof Error ? error.stack ?? error.message : error}`);
  }
}

async function main() {
  await test("memory 网络错误重试 3 次，文案含 cause", async () => {
    installFetch(() => {
      throw fetchFailed();
    });
    await assert.rejects(
      () => memoryTools.remember.execute("1", { text: "网络重试自测" }),
      (error) => {
        assert.match(error.message, /网络错误/);
        assert.match(error.message, /fetch failed/);
        assert.match(error.message, /ECONNRESET/);
        assert.match(error.message, /read ECONNRESET/);
        assert.equal(error.cause?.cause?.code, "ECONNRESET");
        return true;
      },
    );
    assert.equal(fetchCount, 3);
    assert.deepEqual(delays, [300, 800]);
  });

  await test("memory 网络抖动第 3 次成功", async () => {
    installFetch((n) => {
      if (n < 3) throw fetchFailed();
      return jsonResponse(200, { results: [], has_more: false });
    });
    const result = await memoryTools.recall.execute("1", {});
    assert.equal(fetchCount, 3);
    assert.deepEqual(delays, [300, 800]);
    assert.match(textOf(result), /Notion 长期记忆/);
    assert.doesNotMatch(textOf(result), /读取失败/);
  });

  await test("memory 仅 cause code 为 ECONNRESET 时也重试", async () => {
    installFetch(() => {
      const error = new Error("wrapped transport");
      error.cause = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
      throw error;
    });
    const result = await memoryTools.recall.execute("1", {});
    assert.equal(fetchCount, 3);
    assert.deepEqual(delays, [300, 800]);
    assert.match(textOf(result), /ECONNRESET/);
    assert.match(textOf(result), /connection reset/);
  });

  await test("memory AbortError 重试 3 次", async () => {
    installFetch(() => {
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      throw error;
    });
    const result = await memoryTools.recall.execute("1", {});
    assert.equal(fetchCount, 3);
    assert.deepEqual(delays, [300, 800]);
    assert.match(textOf(result), /AbortError/);
  });

  await test("memory HTTP 500 不重试", async () => {
    installFetch(() => jsonResponse(500, { message: "server blew up" }));
    const result = await memoryTools.recall.execute("1", { query: "主题" });
    assert.equal(fetchCount, 1);
    assert.deepEqual(delays, []);
    assert.match(textOf(result), /500/);
    assert.match(textOf(result), /server blew up/);
    assert.doesNotMatch(textOf(result), /网络错误/);
  });

  await test("memory HTTP 401 不重试", async () => {
    installFetch(() => jsonResponse(401, { message: "unauthorized" }));
    const result = await memoryTools.recall.execute("1", {});
    assert.equal(fetchCount, 1);
    assert.deepEqual(delays, []);
    assert.match(textOf(result), /401/);
    assert.match(textOf(result), /unauthorized/);
  });

  await test("memory HTTP 400 文案含 network 也不重试", async () => {
    installFetch(() => jsonResponse(400, { message: "network is invalid filter" }));
    const result = await memoryTools.recall.execute("1", {});
    assert.equal(fetchCount, 1);
    assert.deepEqual(delays, []);
    assert.match(textOf(result), /400/);
  });

  await test("memory 429 按原退避重试后成功", async () => {
    installFetch((n) =>
      n < 3
        ? jsonResponse(429, { message: "rate limited" })
        : jsonResponse(200, { results: [], has_more: false }),
    );
    const result = await memoryTools.recall.execute("1", {});
    assert.equal(fetchCount, 3);
    assert.deepEqual(delays, [900, 1800]);
    assert.match(textOf(result), /Notion 长期记忆/);
    assert.doesNotMatch(textOf(result), /读取失败/);
  });

  await test("memory 429 四次后失败，不按网络错误重试", async () => {
    installFetch(() => jsonResponse(429, { message: "rate limited" }));
    const result = await memoryTools.recall.execute("1", {});
    assert.equal(fetchCount, 4);
    assert.deepEqual(delays, [900, 1800, 2700]);
    assert.match(textOf(result), /429/);
    assert.doesNotMatch(textOf(result), /网络错误/);
  });

  // ── recall 按目录短 id 精确取回 + 附页面正文 ──
  const PAGE_ID = "11112222-3333-4444-8555-666677778888";
  const SHORT_ID = "778888";

  function memoryPage(id, body, kind = "memory") {
    return {
      object: "page",
      id,
      properties: {
        名称: { title: [{ plain_text: body.slice(0, 30) }] },
        内容: { rich_text: [{ plain_text: body }] },
        ID: { rich_text: [{ plain_text: id }] },
        类型: { select: { name: kind } },
        状态: { select: { name: "active" } },
        时间: { date: { start: "2026-11-01" } },
      },
    };
  }

  function childrenResponse(lines) {
    return {
      object: "list",
      has_more: false,
      results: lines.map((line) => ({
        object: "block",
        type: "paragraph",
        paragraph: { rich_text: [{ type: "text", plain_text: line }] },
      })),
    };
  }

  /** 记忆库 query + 页面子块两个接口的假实现 */
  function installMemoryAndBlocks(pages, children) {
    installFetch((n, args) => {
      const url = String(args[0]);
      if (url.includes("/children")) return children();
      void n;
      return jsonResponse(200, { object: "list", results: pages, has_more: false });
    });
  }

  await test("recall 按短 id 精确取回并附页面正文", async () => {
    installMemoryAndBlocks([memoryPage(PAGE_ID, "用户偏好深色主题")], () =>
      jsonResponse(200, childrenResponse(["来源：pa · memory", "正文第一段：深色主题", "正文第二段：不要高亮"])),
    );
    const result = await memoryTools.recall.execute("1", { id: `#${SHORT_ID}` });
    const out = textOf(result);
    assert.equal(fetchCount, 2, "一次 query + 一次读正文");
    assert.match(out, /用户偏好深色主题/);
    assert.match(out, new RegExp(`#${SHORT_ID}`), "要带上短 id 便于核对");
    assert.match(out, new RegExp(PAGE_ID), "要带上完整 pageId");
    assert.match(out, /页面正文要点/);
    assert.match(out, /正文第一段：深色主题\n正文第二段：不要高亮/, "正文按块顺序、块间换行");
    assert.doesNotMatch(out, /读取失败/);
  });

  await test("recall 用完整 pageId（无连字符/大写）也能命中", async () => {
    installMemoryAndBlocks([memoryPage(PAGE_ID, "用户偏好深色主题")], () =>
      jsonResponse(200, childrenResponse(["正文"])),
    );
    const upper = PAGE_ID.replace(/-/g, "").toUpperCase();
    const result = await memoryTools.recall.execute("1", { id: upper });
    assert.match(textOf(result), /用户偏好深色主题/, "大小写不敏感、连字符可有可无");
  });

  await test("recall id 优先于 query", async () => {
    installMemoryAndBlocks(
      [memoryPage(PAGE_ID, "用户偏好深色主题"), memoryPage("99990000-1111-4222-8333-444455556666", "深色主题相关的另一条")],
      () => jsonResponse(200, childrenResponse(["正文"])),
    );
    const result = await memoryTools.recall.execute("1", { id: SHORT_ID, query: "另一条" });
    const out = textOf(result);
    assert.match(out, /用户偏好深色主题/, "给了 id 就只返回那一条");
    assert.doesNotMatch(out, /深色主题相关的另一条/);
  });

  await test("recall 正文读取失败只降级，不整体失败", async () => {
    installFetch((n, args) => {
      const url = String(args[0]);
      if (url.includes("/children")) return jsonResponse(500, { message: "block blew up" });
      void n;
      return jsonResponse(200, { object: "list", results: [memoryPage(PAGE_ID, "用户偏好深色主题")], has_more: false });
    });
    const result = await memoryTools.recall.execute("1", { id: SHORT_ID });
    const out = textOf(result);
    assert.match(out, /用户偏好深色主题/, "属性列内容照常返回");
    assert.match(out, /页面正文读取失败/);
    assert.match(out, /block blew up/);
    assert.doesNotMatch(out, /已降级到本地只读归档/, "不该走到归档降级");
  });

  await test("recall 正文超长截断到 1500 字", async () => {
    const long = "啊".repeat(2000);
    installMemoryAndBlocks([memoryPage(PAGE_ID, "用户偏好深色主题")], () =>
      jsonResponse(200, childrenResponse([long])),
    );
    const out = textOf(await memoryTools.recall.execute("1", { id: SHORT_ID }));
    assert.match(out, /正文已截断到 1500 字/);
    assert.ok(!out.includes("啊".repeat(1501)), "截断后正文不得超过 1500 字");
  });

  await test("recall id 不存在时给提示且不读正文", async () => {
    installMemoryAndBlocks([memoryPage(PAGE_ID, "用户偏好深色主题")], () => jsonResponse(200, childrenResponse(["正文"])));
    const out = textOf(await memoryTools.recall.execute("1", { id: "#zzzzzz" }));
    assert.match(out, /没有找到 id=/);
    assert.equal(fetchCount, 1, "只查主记忆库，不查已退役的第二张索引表，也不读正文");
  });

  await test("recall 支持按条目短 ID 前缀取回原文", async () => {
    const customPage = memoryPage(PAGE_ID, "胡同学用 cf 指 Cloudflare", "memory");
    customPage.properties.ID = { rich_text: [{ plain_text: "mv511m9x7k2p" }] };
    installMemoryAndBlocks([customPage], () => jsonResponse(200, childrenResponse(["补充：gh 指 GitHub"])));
    const out = textOf(await memoryTools.recall.execute("1", { id: "#mv511m" }));
    assert.match(out, /mv511m9x7k2p/);
    assert.match(out, /胡同学用 cf 指 Cloudflare/);
    assert.match(out, /页面正文要点/);
    assert.match(out, /补充：gh 指 GitHub/);
    assert.equal(fetchCount, 2, "一次记忆库 query + 一次页面正文");
  });

  await test("recall query 精确命中 ≤3 条时也附正文", async () => {
    installMemoryAndBlocks(
      [
        memoryPage(PAGE_ID, "用户偏好深色主题"),
        memoryPage("99990000-1111-4222-8333-444455556666", "另一条：深色主题的例外"),
      ],
      () => jsonResponse(200, childrenResponse(["正文要点"])),
    );
    const out = textOf(await memoryTools.recall.execute("1", { query: "深色主题" }));
    assert.match(out, /命中 2 条/);
    assert.equal((out.match(/页面正文要点/g) ?? []).length, 2, "两条命中的都要带正文");
    assert.equal(fetchCount, 3, "一次 query + 两条各读一次正文");
  });

  await test("recall query 精确命中 >3 条时不附正文", async () => {
    const many = [1, 2, 3, 4].map((i) =>
      memoryPage(`${i}1112222-3333-4444-8555-666677778888`, `深色主题第 ${i} 条`),
    );
    installMemoryAndBlocks(many, () => jsonResponse(200, childrenResponse(["正文要点"])));
    const out = textOf(await memoryTools.recall.execute("1", { query: "深色主题" }));
    assert.match(out, /命中 4 条/);
    assert.doesNotMatch(out, /页面正文要点/);
    assert.equal(fetchCount, 1, "超过 3 条就只查属性列");
  });

  // ── remember `basis`（依据）来源追踪、脱敏、合并与关联 ──
  async function withReqEnv(env, fn) {
    const prevId = process.env.PI_REQUEST_ID;
    const prevText = process.env.PI_REQUEST_TEXT;
    if (env.id === undefined) delete process.env.PI_REQUEST_ID;
    else process.env.PI_REQUEST_ID = env.id;
    if (env.text === undefined) delete process.env.PI_REQUEST_TEXT;
    else process.env.PI_REQUEST_TEXT = env.text;
    try {
      return await fn();
    } finally {
      if (prevId === undefined) delete process.env.PI_REQUEST_ID;
      else process.env.PI_REQUEST_ID = prevId;
      if (prevText === undefined) delete process.env.PI_REQUEST_TEXT;
      else process.env.PI_REQUEST_TEXT = prevText;
    }
  }

  function installRememberMock(existingPages = []) {
    const writes = [];
    installFetch((_n, args) => {
      const url = String(args[0]);
      const init = args[1] ?? {};
      const method = String(init.method ?? "GET").toUpperCase();
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      if (method === "POST" && url.includes("/data_sources/") && url.endsWith("/query")) {
        return jsonResponse(200, { object: "list", results: existingPages, has_more: false });
      }
      if (method === "GET" && url.includes("/blocks/") && url.includes("/children")) {
        return jsonResponse(200, { object: "list", results: [], has_more: false });
      }
      if (method === "DELETE" && url.includes("/blocks/")) {
        return jsonResponse(200, { object: "block", archived: true });
      }
      writes.push({ method, url, body });
      return jsonResponse(200, { object: "page", id: "new-page-id" });
    });
    return writes;
  }

  function basisPropOf(write) {
    return (write?.body?.properties?.["依据"]?.rich_text ?? []).map((x) => x.text?.content ?? "").join("");
  }

  await test("remember basis: 实时对话自动挂 req 锚点，保留已有 YYYY-MM-DD 前缀", async () => {
    const fixedNow = new Date(2026, 11, 25, 16, 0, 0);
    assert.equal(
      formatBasis("用户说以后叫 cf", { allowEnvFallback: true, requestId: "abcdef12-3456-7890", now: fixedNow }),
      "2026-12-25 对话（req:abcdef12）：用户说以后叫 cf",
    );
    assert.equal(
      formatBasis("2026-12-20 用户原话：以后用深色主题", { allowEnvFallback: true, requestId: "abcdef12-3456", now: fixedNow }),
      "2026-12-20 用户原话：以后用深色主题",
    );

    const writes = installRememberMock([]);
    await withReqEnv({ id: "9f8e7d6c-1111-2222", text: "随便一句" }, async () => {
      await memoryTools.remember.execute("1", {
        text: "胡同学偏好纯文本简短回复",
        title: "偏爱简短纯文本",
        kind: "taste",
        basis: "用户明确要求少铺垫",
      });
    });
    const post = writes.find((w) => w.method === "POST" && w.url.endsWith("/pages"));
    assert.ok(post, "应新建页面");
    assert.match(basisPropOf(post), /^\d{4}-\d{2}-\d{2} 对话（req:9f8e7d6c）：用户明确要求少铺垫$/);
  });

  await test("remember basis: 未传 basis 时从 PI_REQUEST_TEXT 自动摘录（含空文本兜底）", async () => {
    const fixedNow = new Date(2026, 11, 25, 16, 0, 0);
    const longMsg = "第一行要求\n第二行补充：" + "很长的原话内容".repeat(20);
    const fallback = formatBasis(undefined, { allowEnvFallback: true, requestId: "12345678-aaaa", requestText: longMsg, now: fixedNow });
    assert.match(fallback, /^2026-12-25 对话（req:12345678）：「第一行要求 第二行补充：.+…」$/);
    assert.ok(!fallback.includes("\n"), "摘录必须单行化");

    assert.equal(
      formatBasis(undefined, { allowEnvFallback: true, requestId: "12345678-aaaa", requestText: "   ", now: fixedNow }),
      "2026-12-25 对话（req:12345678）",
    );

    const writes = installRememberMock([]);
    await withReqEnv({ id: "cafe1234-9999", text: "记住：周三下午不排会" }, async () => {
      await memoryTools.remember.execute("1", {
        text: "周三下午不安排会议",
        title: "周三下午不排会",
        kind: "memory",
      });
    });
    const post = writes.find((w) => w.method === "POST" && w.url.endsWith("/pages"));
    assert.match(basisPropOf(post), /^\d{4}-\d{2}-\d{2} 对话（req:cafe1234）：「记住：周三下午不排会」$/);
  });

  await test("remember basis: scrub() 彻底脱敏邮箱、密钥、Bearer 与平台令牌前缀", async () => {
    const dirtyBasis =
      "联系 alice@example.com，password: superSecret123，Bearer myTopSecretJwt，ntn_1234567890abcdef，ghp_abcdefghij1234567890，tvly-dev-secretkey99，sk-live1234567890abcd";
    const writes = installRememberMock([]);
    await withReqEnv({ id: "sec12345-0000", text: dirtyBasis }, async () => {
      await memoryTools.remember.execute("1", {
        text: "对外通知只走专用渠道",
        title: "通知渠道约定",
        kind: "memory",
        basis: dirtyBasis,
      });
    });
    const post = writes.find((w) => w.method === "POST" && w.url.endsWith("/pages"));
    const savedBasis = basisPropOf(post);
    assert.ok(savedBasis.includes("[邮箱已隐藏]"));
    for (const secret of ["alice@example.com", "superSecret123", "myTopSecretJwt", "ntn_1234567890abcdef", "ghp_abcdefghij1234567890", "tvly-dev-secretkey99", "sk-live1234567890abcd"]) {
      assert.ok(!savedBasis.includes(secret), `依据列绝不能泄露敏感串 ${secret}，实际：${savedBasis}`);
    }
  });

  await test("remember basis: merge_with 省略时保留原依据，传入时追加去重并最多留最近 3 条且 ≤300 字", async () => {
    // 纯函数验证最近 3 条 + 去重 + 300 字上限
    assert.equal(mergeBasis("2026-12-01 旧依据", undefined), "2026-12-01 旧依据");
    assert.equal(
      mergeBasis("2026-12-01 第一条；2026-12-02 第二条；2026-12-03 第三条", "2026-12-04 第四条"),
      "2026-12-02 第二条；2026-12-03 第三条；2026-12-04 第四条",
    );
    assert.equal(
      mergeBasis("2026-12-01 重复项；2026-12-02 中间项", "2026-12-01 重复项"),
      "2026-12-02 中间项；2026-12-01 重复项",
    );
    const capped = mergeBasis(`${"甲".repeat(160)}；${"乙".repeat(160)}`, "丙".repeat(160));
    assert.ok(capped.length <= 300, `合并后依据应 ≤300 字，实际 ${capped.length}`);
    assert.ok(capped.includes("丙".repeat(160)), "超长裁剪应优先保留最新依据");

    // 端到端 merge_with：省略 basis 不清空原有依据
    const targetPage = memoryPage(PAGE_ID, "旧版本项目说明", "project");
    targetPage.properties.ID = { rich_text: [{ plain_text: "proj0001" }] };
    targetPage.properties["依据"] = { rich_text: [{ plain_text: "2026-12-01 初始依据" }] };

    const writesKeep = installRememberMock([targetPage]);
    await withReqEnv({ id: "merge111-aaaa", text: "更新一下" }, async () => {
      await memoryTools.remember.execute("1", {
        text: "更新后项目说明",
        kind: "project",
        merge_with: "proj0001",
      });
    });
    const patchKeep = writesKeep.find((w) => w.method === "PATCH" && w.url.includes(`/pages/${PAGE_ID}`));
    assert.equal(basisPropOf(patchKeep), "2026-12-01 初始依据", "merge_with 未传 basis 时不得清空原依据");

    // 端到端 merge_with：传入新 basis 追加保留历史
    const writesAppend = installRememberMock([targetPage]);
    await withReqEnv({ id: "merge222-bbbb", text: "补充一句" }, async () => {
      await memoryTools.remember.execute("1", {
        text: "再次更新项目说明",
        kind: "project",
        merge_with: "proj0001",
        basis: "核对 README.md",
      });
    });
    const patchAppend = writesAppend.find((w) => w.method === "PATCH" && w.url.includes(`/pages/${PAGE_ID}`));
    assert.match(basisPropOf(patchAppend), /^2026-12-01 初始依据；\d{4}-\d{2}-\d{2} 对话（req:merge222）：核对 README\.md$/);
  });

  await test("remember basis: link_to 组合可读依据与 关联:<id>，定时任务无 PI_REQUEST_ID 正常格式化", async () => {
    const targetPage = memoryPage(PAGE_ID, "写作不要分碎段", "taste");
    targetPage.properties.ID = { rich_text: [{ plain_text: "taste009" }] };

    // 实时对话 link_to + 显式 basis
    const writesLive = installRememberMock([targetPage]);
    await withReqEnv({ id: "link1111-aaaa", text: "补一条关联" }, async () => {
      await memoryTools.remember.execute("1", {
        text: "长文只在列表与代码块处分段",
        title: "长文分段规则",
        kind: "taste",
        link_to: "taste009",
        basis: "用户点名批评碎段",
      });
    });
    const postLive = writesLive.find((w) => w.method === "POST" && w.url.endsWith("/pages"));
    assert.match(basisPropOf(postLive), /^\d{4}-\d{2}-\d{2} 对话（req:link1111）：用户点名批评碎段（关联:taste009）$/);

    // 非对话定时任务（无 PI_REQUEST_ID）：link_to 无 basis 仅落 关联:<id>
    const writesSchedLink = installRememberMock([targetPage]);
    await withReqEnv({ id: undefined, text: undefined }, async () => {
      await memoryTools.remember.execute("1", {
        text: "笔记保持完整段落结构",
        title: "笔记段落结构",
        kind: "taste",
        link_to: "taste009",
      });
    });
    const postSchedLink = writesSchedLink.find((w) => w.method === "POST" && w.url.endsWith("/pages"));
    assert.equal(basisPropOf(postSchedLink), "关联:taste009");

    // 非对话定时任务（无 PI_REQUEST_ID）：传入周整理 basis 加本地日期前缀
    const writesSched = installRememberMock([]);
    await withReqEnv({ id: undefined, text: undefined }, async () => {
      await memoryTools.remember.execute("1", {
        text: "每周一晚整理 Notion 记忆",
        title: "记忆周整理约定",
        kind: "memory",
        basis: "周整理（user:msg-42）：「以后每周一整理」",
      });
    });
    const postSched = writesSched.find((w) => w.method === "POST" && w.url.endsWith("/pages"));
    assert.match(basisPropOf(postSched), /^\d{4}-\d{2}-\d{2} 周整理（user:msg-42）：「以后每周一整理」$/);

    // 非对话定时任务未传 basis 保持为空
    const writesSchedEmpty = installRememberMock([]);
    await withReqEnv({ id: undefined, text: undefined }, async () => {
      await memoryTools.remember.execute("1", {
        text: "纯测试无依据条目",
        title: "无依据条目",
        kind: "memory",
      });
    });
    const postSchedEmpty = writesSchedEmpty.find((w) => w.method === "POST" && w.url.endsWith("/pages"));
    assert.equal(basisPropOf(postSchedEmpty), "");
  });

  await test("notion_search 网络错误重试 3 次，文案含 cause", async () => {    installFetch(() => {
      throw fetchFailed();
    });
    await assert.rejects(
      () => notionTools.notion_search.execute("1", { query: "pa-work" }),
      (error) => {
        assert.match(error.message, /网络错误/);
        assert.match(error.message, /fetch failed/);
        assert.match(error.message, /ECONNRESET/);
        assert.match(error.message, /read ECONNRESET/);
        assert.equal(error.cause?.cause?.code, "ECONNRESET");
        return true;
      },
    );
    assert.equal(fetchCount, 3);
    assert.deepEqual(delays, [300, 800]);
  });

  await test("notion_search 非网络异常不重试", async () => {
    installFetch(() => {
      throw new Error("boom");
    });
    await assert.rejects(() => notionTools.notion_search.execute("1", { query: "x" }), /boom/);
    assert.equal(fetchCount, 1);
    assert.deepEqual(delays, []);
  });

  await test("notion_search HTTP 500 不重试", async () => {
    installFetch(() => jsonResponse(500, { message: "upstream" }));
    await assert.rejects(
      () => notionTools.notion_search.execute("1", { query: "x" }),
      (error) => {
        assert.match(error.message, /500/);
        assert.match(error.message, /upstream/);
        assert.doesNotMatch(error.message, /网络错误/);
        return true;
      },
    );
    assert.equal(fetchCount, 1);
    assert.deepEqual(delays, []);
  });

  await test("notion_search HTTP 401 不重试", async () => {
    installFetch(() => jsonResponse(401, { message: "bad token" }));
    await assert.rejects(() => notionTools.notion_search.execute("1", { query: "x" }), /401/);
    assert.equal(fetchCount, 1);
    assert.deepEqual(delays, []);
  });

  await test("notion_search 429 退避后成功", async () => {
    installFetch((n) => (n < 3 ? jsonResponse(429, { message: "rate limited" }) : jsonResponse(200, { results: [] })));
    const result = await notionTools.notion_search.execute("1", { query: "pa-work" });
    assert.equal(fetchCount, 3);
    assert.deepEqual(delays, [900, 1800]);
    assert.match(textOf(result), /没有搜到|搜索结果/);
  });

  await test("notion_read 网络错误信息含 cause", async () => {
    installFetch(() => {
      throw fetchFailed();
    });
    const result = await notionTools.notion_read.execute("1", {
      page_id: "3feb46199bae80399ff5ffa86f5d9002",
    });
    // markdown 失败会再走 blocks，两条路径各自重试 3 次。
    assert.equal(fetchCount, 6);
    assert.deepEqual(delays, [300, 800, 300, 800]);
    assert.match(textOf(result), /fetch failed/);
    assert.match(textOf(result), /ECONNRESET/);
    assert.match(textOf(result), /read ECONNRESET/);
  });

  clearTimeout(watchdog);
  Date.now = realNow;
  globalThis.setTimeout = realSetTimeout;
  console.log(
    `\n${passed}/${passed + failures.length} 通过` + (failures.length ? `，失败：${failures.join("、")}` : ""),
  );
  if (failures.length) process.exit(1);
  console.log("UNIT ALL PASS");
}

main().catch((error) => {
  clearTimeout(watchdog);
  console.error("FAIL 自测异常退出:", error);
  process.exit(1);
});
