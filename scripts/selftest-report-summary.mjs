// 离线验证终态通知：不启动服务、不调用模型、不派发任务、不写 memory/。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deliveryText } from "../src/delivery-pipeline.ts";
import noticeContext from "../src/notice-context.ts";
import { coveredJobNotices, jobNoticeId, jobNoticeReceipt, readJobNoticeReceipts } from "../src/job-notice-receipt.ts";
import { RETELL_MAX, acceptUserCopy, attentionNotice, delegationFallbackNotice, noticeSendDecision, retellFallbackRecord, retellPrompt, startupFailureNotice, telegramPrivateChatId, userCopyRejectDetail } from "../src/user-notice.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(path.join(root, "src", "main.ts"), "utf8");
const MARKER = "CA_REPORT_zz9";
const SNAP = "终端快照" + "甲乙丙丁戊己庚辛壬癸".repeat(4);
const PASSED = "登录失败提示改清楚了，独立验收已通过。";
const OPEN = "登录提示那边有改动，但这块还没核过。";
const PLACEHOLDER = "事情已经收尾，通知没写出来，细节在验收文件里。";
let checks = 0;
const pass = (message) => { checks += 1; console.log(`ok ${checks} ${message}`); };

function sliceDeclaration(text, signature) {
  const start = text.indexOf(signature);
  assert(start >= 0, `main.ts 缺少 ${signature}`);
  let paren = 0;
  let angle = 0;
  let quote = null;
  let started = false;
  let open = -1;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "(") { paren += 1; started = true; }
    else if (ch === ")") paren -= 1;
    else if (ch === "<" && paren === 0 && started) angle += 1;
    else if (ch === ">" && paren === 0 && angle > 0) angle -= 1;
    else if (ch === "{" && paren === 0 && angle === 0 && started) { open = i; break; }
  }
  assert(open > 0, `${signature} 缺少函数体`);
  let depth = 0;
  quote = null;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") { const nl = text.indexOf("\n", i); i = nl < 0 ? text.length : nl; continue; }
    if (ch === "/" && text[i + 1] === "*") { const close = text.indexOf("*/", i + 2); i = close < 0 ? text.length : close + 1; continue; }
    if (ch === "\"" || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") { depth -= 1; if (depth === 0) return text.slice(start, i + 1); }
  }
  throw new Error(`${signature} 函数体未闭合`);
}

try {
  assert.equal(acceptUserCopy("", [SNAP]), "");
  assert.equal(acceptUserCopy(PLACEHOLDER, [SNAP]), "");
  assert.equal(userCopyRejectDetail(PLACEHOLDER, []), "placeholder");
  assert.equal(acceptUserCopy(`前面还有一句。${PLACEHOLDER}`, []), "");
  assert.equal(acceptUserCopy(PASSED, [SNAP, `{"summary":"${MARKER}"}`]), PASSED);
  assert.equal(acceptUserCopy("原先这件事还没完成。现在已经按目标做完。做了登录提示。过，核对通过。无需动手。", []), "");
  assert.equal(userCopyRejectDetail("原先这件事还没完成。现在已经按目标做完。做了登录提示。过，核对通过。无需动手。", []), "template");
  const withTools = "做了项目，仓库无 tsconfig、node_modules，也没跑 npm、pnpm、yarn、tsc，PID 只是说明进程。TypeScript 没装，也没提交 git。";
  assert.equal(userCopyRejectDetail(withTools, []), null);
  assert.equal(acceptUserCopy(withTools, []), withTools);
  assert.equal(noticeSendDecision(withTools).send, true);
  const toolExcerpt = "但 typecheck 没能跑成：仓库本来就没有 tsconfig，也没装 TypeScript，只能等真正部署到 bot 上时看运行日志。我没重启你的 bot，也没提交 git；要不要重启让它生效，你说一声。";
  assert.equal(acceptUserCopy(toolExcerpt, []), toolExcerpt);
  assert.equal(noticeSendDecision(toolExcerpt).send, true);
  const gold = "戳一戳的回复功能已经做完，并已写入代码。之前 bot 对戳一戳完全没反应，因为通知事件里只处理了成员增减和撤回。现在只要机器人本人被戳，且发生在娱乐模式群里，就会按以下规则处理：同一个人第一次被戳时必定回一句，之后每次按 0.4 的概率决定是否回；同一个人在同一个群里的回复间隔至少 10 分钟，同一个群里两次回复之间至少隔 60 秒。这几个数值都写进配置了，你想调随时改。回复走当前模型，限制在 40 字内；模型超时或报错时，就发一句本地兜底的话，不会在群里出丑，也不影响其他消息。\n验证情况：自带的 poke 测试脚本全部通过，实际运行了事件解析、模式门控、首次必回、概率分支、双冷却、模型失败兜底，以及一套模拟的完整收发链路；另外两个原有的自检脚本也仍然通过，说明没有影响别的功能。但 typecheck 没能跑成：仓库本来就没有 tsconfig，也没装 TypeScript，只能等真正部署到 bot 上时看运行日志。我没重启你的 bot，也没提交 git；要不要重启让它生效，你说一声。";
  assert.equal(userCopyRejectDetail(gold, []), null);
  assert.equal(acceptUserCopy(gold, []), gold);
  assert.equal(noticeSendDecision(gold).send, true);
  assert.equal(noticeSendDecision(gold).text, gold);
  assert.equal(noticeSendDecision(gold, [], true).detail, "result-too-long");
  assert.equal(noticeSendDecision("任务已取消。仓库仍是干净的。测试没有跑。", [], true).detail, "result-too-long");
  assert.equal(noticeSendDecision(PASSED, [], true).text, PASSED);
  assert.equal(acceptUserCopy("登录提示改好了。\n```\nconst x = 1;\n```", []), "");
  assert.equal(userCopyRejectDetail("登录提示改好了。\n```\nconst x = 1;\n```", []), "code-fence");
  assert.equal(userCopyRejectDetail("登录改好了。function poke(){ return true; }", []), "code-markup");
  const pathDump = "这次动了 src/a.ts、src/b/c.ts、lib/d/e.ts。登录提示改好了。";
  assert.equal(acceptUserCopy(pathDump, []), "");
  assert.equal(userCopyRejectDetail(pathDump, []), "path-dump");
  const OLD_LATIN = /[A-Za-z][A-Za-z0-9_.:/+-]{2,}/;
  const withNames = "登录失败时会说明原因。Cursor 上的 PR16 已经合进去了，我核对过，是通过的。";
  assert.match(withNames, OLD_LATIN);
  assert.equal(userCopyRejectDetail(withNames, []), null);
  assert.equal(acceptUserCopy(withNames, []), withNames);
  const withPath = "改动在 src/login.ts，登录失败时会说明原因。我核对过，是通过的。";
  assert.match(withPath, /[/\\]/);
  assert.match(withPath, OLD_LATIN);
  assert.equal(acceptUserCopy(withPath, []), withPath);
  const withBackslash = "改动在 D:\\work\\login.ts，登录失败时会说明原因。我核对过，是通过的。";
  assert.match(withBackslash, /[/\\]/);
  assert.equal(acceptUserCopy(withBackslash, []), withBackslash);
  const withAcronym = "做了项目：+ESM+，零运行时依赖，非。";
  assert.match(withAcronym, OLD_LATIN);
  assert.equal(acceptUserCopy(withAcronym, []), withAcronym);
  assert.equal(acceptUserCopy("Cursor PR16 is merged.", []), "");
  assert.equal(userCopyRejectDetail("Cursor PR16 is merged.", []), "no-han");
  assert.equal(userCopyRejectDetail("   ", []), "empty");
  assert.equal(userCopyRejectDetail("说明写在 https://example.com/login 。我核对过。", []), "url");
  assert.equal(acceptUserCopy("说明写在 https://example.com/login 。我核对过。", []), "");
  const withMarker = `登录提示改好了。${MARKER}`;
  assert.match(withMarker, OLD_LATIN);
  assert.equal(acceptUserCopy(withMarker, [`{"summary":"${MARKER}"}`]), withMarker);
  assert.equal(acceptUserCopy(SNAP, [SNAP]), "");
  assert.equal(userCopyRejectDetail(SNAP, [SNAP]), "pasted");
  assert.equal(acceptUserCopy(`${OPEN}${SNAP.slice(0, 40)}`, [SNAP]), "");
  const long = Array.from({ length: 6 }, () => `${"好".repeat(90)}。`).join("");
  const clipped = acceptUserCopy(long, []);
  assert.notEqual(clipped, "");
  assert.ok([...clipped].length <= RETELL_MAX);
  assert.ok(clipped.endsWith("。"));
  assert.equal(acceptUserCopy("好".repeat(500), []), "");
  assert.equal(userCopyRejectDetail("好".repeat(500), []), "no-sentence");
  const longDraft = `登录提示改好了。${"甲".repeat(500)}`;
  const record = retellFallbackRecord({ reason: "filter-rejection", detail: "pasted\nraw", draft: longDraft, jobId: "ca-1" });
  assert.match(record, /^\[notify\] 转述未采用 reason=filter-rejection job=ca-1 detail=pasted raw draft=/);
  assert.match(record, /共\d+字/);
  assert.equal(record.includes("\n"), false);
  assert.match(retellFallbackRecord({ reason: "exception", detail: "", draft: "" }), /reason=exception detail=\(无\) draft=\(空\)/);
  assert.match(retellFallbackRecord({ reason: "call-failure", detail: "timeout", draft: withNames, jobId: "ca-x" }), /reason=call-failure job=ca-x detail=timeout draft=登录失败时会说明原因/);
  pass("合格中文会留下，夹英文词也可以；空话、占位句、原文和快照不发给用户");

  const report = { summary: `登录提示改清楚了 ${MARKER}`, changedFiles: ["src/login.ts"] };
  const prompt = retellPrompt({
    task: "把登录失败的提示改清楚",
    status: "completed",
    report,
    acceptance: { verdict: "passed", summary: "登录失败时会说明原因" },
  });
  assert.match(prompt, new RegExp(MARKER));
  assert.match(prompt, /CA 交付/);
  assert.match(prompt, /一两句白话.*结果和最关键的原因/);
  assert.match(prompt, /只有确实需要用户操作时/);
  assert.match(prompt, /跳过未执行的检查、未改动的文件/);
  assert.match(prompt, /主服务负责投递/);
  assert.doesNotMatch(prompt, /调用 telegram_send/);
  assert.doesNotMatch(prompt, /原先是什么样|哪些没验证成/);
  assert.doesNotMatch(prompt, /戳一戳|0\.4|娱乐模式/);
  const timeoutPrompt = retellPrompt({ task: "把登录失败的提示改清楚", status: "timed_out", note: "超过 PA 窗口，卡在编译" });
  assert.match(timeoutPrompt, /取消、失败或超时就报实际终态/);
  assert.match(timeoutPrompt, /超过 PA 窗口，卡在编译/);
  const conversationPrompt = retellPrompt({ task: "读取附件", status: "failed", conversation: true, note: "准备附件失败" });
  assert.match(conversationPrompt, /用户请求：读取附件/);
  assert.match(conversationPrompt, /失败记录：准备附件失败/);
  assert.doesNotMatch(conversationPrompt, /独立验收|CA 交付/);
  assert.doesNotMatch(timeoutPrompt, /CA 交付：|独立验收：/);
  assert.match(retellPrompt({ task: "把登录失败的提示改清楚", status: "failed", launchPhase: "prompting", note: "中途出错：连接中断" }), /指令是否送达尚未确认[\s\S]*连接中断/);
  assert.doesNotMatch(prompt, new RegExp(SNAP));
  assert.doesNotMatch(prompt, /终端快照（待核实）/);
  const spoken = "登录失败以前只会弹一句看不懂的话。这次改成会说明是超时还是账号不对，Cursor 上这件事做完了。我核对过失败提示的两条路径，都通过了；页面上旧按钮没另写脚本，所以那部分还没核。你刷新一下就能看到，不用重启。";
  assert.equal(noticeSendDecision(spoken).send, true);
  assert.equal(noticeSendDecision(spoken).text, spoken);
  assert.match(spoken, /Cursor/);
  assert.doesNotMatch(spoken, /戳一戳/);
  assert.equal(noticeSendDecision(PLACEHOLDER).send, false);
  assert.equal(noticeSendDecision("Cursor PR16 is merged.").detail, "no-han");
  assert.equal(telegramPrivateChatId(["100000002"], { channel: "telegram", chatId: "-100" }), "100000002");
  assert.equal(telegramPrivateChatId(["100000002"], { channel: "telegram", chatId: "100000002" }), "100000002");
  assert.equal(telegramPrivateChatId([], { channel: "telegram", chatId: "100000002" }), "");
  assert.equal(acceptUserCopy(PASSED, [JSON.stringify(report), SNAP]), PASSED);
  assert.doesNotMatch(PASSED, new RegExp(MARKER));
  pass("提示词要求按这次任务写完整白话并交给主服务投递；示例任务不会被照抄");

  assert.equal(deliveryText({
    state: "cleaned", mode: "git-worktree",
    targetReview: { verdict: "passed", summary: `原项目 ${MARKER}` },
    executionReview: { verdict: "passed", summary: `${MARKER} npx tsc /memory/worktrees/ca-1` },
  }), "原项目已更新");
  assert.equal(deliveryText({ state: "rolled_back", targetReview: { verdict: "failed", summary: SNAP } }), "改动已撤回");
  assert.equal(deliveryText({ state: "blocked", executionReview: { verdict: "failed", summary: "bad" } }), "验收没通过");
  assert.equal(deliveryText({ state: "changes_ready" }), "这块还没核过");
  pass("任务列表状态不是聊天文案，也不带报告原文");

  assert.equal(attentionNotice("ca-x", "15 分钟无进展"), "后台任务 ca-x 需要关注，15 分钟无进展。");
  assert.doesNotMatch(attentionNotice("ca-x", `${MARKER} ${SNAP}`), new RegExp(`${MARKER}|终端快照`));
  assert.match(attentionNotice("ca-x", `${MARKER} {"summary":"done"}`), /连续一段时间未观察到进展/);
  pass("需要关注仍是短提示，不贴原始输出");

  const savedContext = process.env.PA_DELIVERED_NOTICE_CONTEXT;
  try {
    const text = "Codex 启动时要求确认目录信任，任务指令未发出。";
    process.env.PA_DELIVERED_NOTICE_CONTEXT = JSON.stringify([{ text }]);
    let hook;
    noticeContext({ on: (event, callback) => { assert.equal(event, "context"); hook = callback; } });
    const messages = [
      { role: "user", content: "之前的提问" },
      { role: "assistant", content: [] },
      { role: "user", content: [{ type: "text", text: "刚才怎么了？" }, { type: "image", data: "fake-image" }] },
      { role: "toolResult", content: [] },
    ];
    const next = hook({ messages }).messages;
    assert.deepEqual(next[2].content.slice(0, -1), messages[2].content);
    assert(next[2].content.at(-1).text.includes(text));
    assert(!JSON.stringify(messages).includes(text), "当前用户消息和会话原文不被修改");
    assert.equal(next[0], messages[0]);
    assert.equal(next[3], messages[3]);
    assert.equal(process.env.PA_DELIVERED_NOTICE_CONTEXT, undefined);
  } finally {
    if (savedContext === undefined) delete process.env.PA_DELIVERED_NOTICE_CONTEXT;
    else process.env.PA_DELIVERED_NOTICE_CONTEXT = savedContext;
  }
  pass("回执作为当前模型调用的临时上下文，保留原始会话消息");

  const system = readFileSync(path.join(root, "workspace", ".pi", "SYSTEM.example.md"), "utf8");
  assert.match(system, /持久通知队列/);
  assert.match(system, /没有从验收文件或工具结果里读到的内容，不要说成事实/);

  const decl = (signature) => stripTypeScriptTypes(sliceDeclaration(source, signature), { mode: "transform" });
  let run = async () => ({ ok: true, text: PASSED });
  const logs = [];
  const prompts = [];
  const noticeRunner = { busy: 0, run: (prompt, options) => { assert.equal(options.noTools, true); prompts.push(prompt); return run(prompt); } };
  const retell = new Function("noticeRunner", "noticeConcurrency", "currentModelSpec", "userId", "retellPrompt",
    "noticeSendDecision", "log", "retellFallbackRecord", "errText", decl("async function retellForUser(") + "\nreturn retellForUser;")(
     noticeRunner, 2, () => "mock", "me", retellPrompt, noticeSendDecision, (v) => logs.push(v), retellFallbackRecord, String);
  const handler = decl("async function handleDelegationEvent(");
  const job = { id: "ca-test", name: "login-fix", task: "修复登录", status: "completed", source: { channel: "qq", target: "group:123" },
    report, lastOutput: SNAP, message: "依赖未安装" };
  const notes = new Map(), chats = new Map(), acks = [];
  const foregroundReplies = new Map(), foregroundDeliveries = new Map();
  const foregroundId = "foreground-turn";
  let onWait = () => {};
  const reported = new Function("jobNoticeReceipt", "jobView", "requests", "notifications", "foregroundNoticeWaitMs", "delay",
    decl("async function foregroundReportedJob(") + "\nreturn foregroundReportedJob;")(
    jobNoticeReceipt, (value) => value, { list: () => [...foregroundReplies.values()], get: (id) => foregroundReplies.get(id) },
    { get: (id) => foregroundDeliveries.get(id) }, 20, async () => onWait());
  let review = async () => ({ verdict: "passed", summary: "登录检查通过。" });
  let outcome;
  const handle = new Function("activeRequestId", "jobNoticeId", "foregroundReportedJob", "broadcastJobs", "notifications", "store", "server", "deliveryPipeline", "delegations",
     "reviewDelegation", "retellForUser", "attentionNotice", "delegationFallbackNotice", "startupFailureNotice", "redactSensitive", "telegramPrivateChatId", "telegramAllowFrom",
    "config", handler + "\nreturn handleDelegationEvent;")(
     foregroundId, jobNoticeId, reported, () => {}, { get: id => notes.get(id), put: n => { assert(!notes.has(n.id)); notes.set(n.id, n); return n; }, ack: id => acks.push(id) },
    { appendOnce: m => { const inserted = !chats.has(m.id); chats.set(m.id, m); return { inserted, message: m }; } },
    { broadcast() {} }, { run: async () => outcome }, { setDeliveryHold() {} }, (...args) => review(...args), retell, attentionNotice,
     delegationFallbackNotice, startupFailureNotice, s => s, telegramPrivateChatId, ["42"], { telegram: { enabled: true } });
  async function terminal(extra = {}) {
    const item = { ...job, id: "ca-" + notes.size, ...extra };
    await handle(item, "terminal");
    const result = [...notes.values()].at(-1);
    assert.equal(result.kind, "job");
    assert.deepEqual(result.source, { channel: "telegram", chatId: "42" });
    assert.equal(result.text, chats.get(result.id).text);
    return result;
  }
  const done = await terminal();
  assert.equal(done.text, PASSED);
  await handle({ ...job, id: "ca-0" }, "terminal");
  assert.equal(notes.size, 1);
  assert.deepEqual(acks, []);
  pass("模型的白话原样进入私聊待投递队列及历史，主程序不追加结论或编号");
  const cancelled = { ...job, id: "ca-covered-cancellation", status: "cancelled", finishedAt: "2026-01-02T00:00:00.000Z" };
  const cancellation = jobNoticeReceipt(cancelled);
  assert(cancellation?.cancelled);
  assert.deepEqual(readJobNoticeReceipts({ jobs: [{ noticeReceipt: cancellation }, { noticeReceipt: {} }] }), [cancellation]);
  assert.deepEqual(coveredJobNotices("收到，我正在取消。", [cancellation], cancellation), []);
  assert.deepEqual(coveredJobNotices("还没确认是否已取消。", [cancellation], cancellation), []);
  assert.deepEqual(coveredJobNotices("已取消。", [cancellation], cancellation), [cancellation.key]);
  assert.deepEqual(coveredJobNotices(cancellation.text, [cancellation]), [cancellation.key]);
  const privateSource = { channel: "telegram", chatId: "42" };
  const reply = { id: foregroundId, source: privateSource, status: "completed", reply: "已取消。", meta: { coveredNotices: [cancellation.key] } };
  const queued = { source: privateSource, text: reply.reply };
  foregroundReplies.set(foregroundId, reply);
  foregroundDeliveries.set(`reply:${foregroundId}`, queued);
  assert.equal(await reported(cancelled, privateSource, undefined, false), false, "入队还不算完成投递");
  foregroundReplies.set(foregroundId, { ...reply, status: "running", meta: undefined });
  onWait = () => {
    foregroundReplies.set(foregroundId, reply);
    foregroundDeliveries.set(`reply:${foregroundId}`, { ...queued, ackedAt: "2026-01-02T00:00:01.000Z" });
  };
  const beforeCancellation = notes.size;
  const beforeRetell = prompts.length;
  await handle(cancelled, "terminal");
  assert.equal(notes.size, beforeCancellation);
  assert.equal(prompts.length, beforeRetell);
  assert.equal(await reported(cancelled, { ...privateSource, threadId: 9 }, undefined, false), false);
  assert.equal(await reported({ ...cancelled, message: "取消后发现需要人工复核" }, privateSource, undefined, false), false);
  assert.equal(await reported({ ...cancelled, cleanupError: "关闭失败" }, privateSource, undefined, false), false);
  run = async () => {
    foregroundReplies.set(foregroundId, reply);
    foregroundDeliveries.set(`reply:${foregroundId}`, { ...queued, ackedAt: "2026-01-02T00:00:01.000Z" });
    return { ok: true, text: "后台任务已取消。" };
  };
  foregroundReplies.clear();
  foregroundDeliveries.clear();
  await handle(cancelled, "terminal");
  assert.equal(notes.size, beforeCancellation, "后台转述期间已经投递了同一结果，也不再发");
  const attention = { ...job, status: "needs_attention", attentionAt: cancelled.finishedAt, attentionSequence: 1, message: "正在等待审批" };
  assert.notEqual(jobNoticeReceipt(attention).key, jobNoticeReceipt({ ...attention, attentionSequence: 2 }).key);
  foregroundReplies.clear();
  foregroundDeliveries.clear();
  pass("同一结果实际投递后跳过后台回执，保留待处理、新故障和不同聊天的通知");
  for (const failure of [async () => { throw new Error("model down"); }, async () => ({ ok: false, error: "offline" }),
      async () => ({ ok: true, text: PLACEHOLDER }), async () => ({ ok: true, text: SNAP })]) {
    run = failure;
    const result = await terminal({ status: "failed", launchPhase: "submitted" });
    assert.match(result.text, /login-fix.*执行失败/);
    assert(!result.text.includes(MARKER));
  }
  assert(logs.some(s => s.includes("reason=exception")) && logs.some(s => s.includes("reason=filter-rejection")));
  const callsBeforeLaunchFailures = prompts.length;
  for (const [launchPhase, status, expected, phaseRecord] of [
    ["preparing_files", "failed", /准备项目文件时失败.*指令尚未发出/, /指令尚未发出，停在准备项目文件/],
    ["creating", "failed", /创建终端工作区时失败.*指令尚未发出/, /指令尚未发出，停在创建终端工作区/],
    ["starting_agent", "timed_out", /启动执行器时超时.*指令尚未发出/, /指令尚未发出，停在启动执行器/],
    ["prompting", "failed", /投递失败.*是否送达尚未确认/, /指令是否送达尚未确认/],
    ["prompting", "timed_out", /投递超时.*是否送达尚未确认/, /指令是否送达尚未确认/],
  ]) {
    assert.match((await terminal({ launchPhase, status })).text, expected);
    assert.match(prompts.at(-1), phaseRecord);
  }
  assert.equal(prompts.length, callsBeforeLaunchFailures + 5, "启动和投递故障先交给模型一次");
  const trustJob = { status: "failed", launchPhase: "starting_agent", startupBlocker: "folder-trust", worker: "codex", cwd: "D:\\example-project" };
  const trustCopy = "QQBot 文件解析任务没启动，Codex 要求先确认目录信任。";
  run = async () => ({ ok: true, text: trustCopy });
  assert.equal((await terminal(trustJob)).text, trustCopy);
  assert.match(prompts.at(-1), /确认是否信任 D:\\example-project/);
  run = async () => ({ ok: true, text: "任务未投递。仓库工作树干净。类型检查没跑。" });
  assert.equal((await terminal(trustJob)).text, "后台任务 login-fix 未投递，Codex 启动时要求确认是否信任 D:\\example-project。");
  assert(logs.some((line) => line.includes("detail=result-too-long")));
  noticeRunner.busy = 2;
  const callsBeforeBusy = prompts.length;
  assert.match((await terminal({ status: "failed", launchPhase: "submitted" })).text, /执行失败/);
  assert.equal(prompts.length, callsBeforeBusy, "转述执行器忙时直接使用兜底，不排队");
  noticeRunner.busy = 0;
  const modelCopy = "登录提示这次没改成，运行时缺依赖。";
  run = async () => ({ ok: true, text: modelCopy });
  for (const status of ["failed", "timed_out", "cancelled"]) {
    assert.equal((await terminal({ status })).text, modelCopy);
    assert(prompts.at(-1).includes(`任务状态：${status}`));
    assert(prompts.at(-1).includes(job.message));
  }
  review = async () => ({ verdict: "failed", summary: "登录测试失败。" });
  await terminal();
  assert.match(prompts.at(-1), /独立验收：failed。登录测试失败/);
  outcome = { delivered: false, record: { executionReview: { verdict: "passed" } } };
  await terminal({ deliveryManaged: true });
  assert.match(prompts.at(-1), /独立验收：unverified。.*原项目交付尚未确认/);
  outcome = { delivered: true, interrupted: true, record: { targetReview: { verdict: "passed" } } };
  await terminal({ deliveryManaged: true });
  assert.match(prompts.at(-1), /独立验收：unverified。.*收尾尚未确认/);
  pass("转述失败或草稿被过滤时发送系统回执，标明投递状态且不附原始输出");
  review = async () => { throw new Error("review interrupted"); };
  const stuck = { ...job, id: "review-retry" };
  const before = notes.size;
  for (let i = 0; i < 2; i++) await assert.rejects(handle(stuck, "terminal"), /review interrupted/);
  assert.equal(notes.size, before);
  review = async () => ({ verdict: "passed", summary: "复验通过。" });
  run = async () => ({ ok: true, text: "登录提示的复验通过了。" });
  await handle(stuck, "terminal");
  assert.match([...notes.values()].at(-1).text, /复验通过/);
  run = async () => ({ ok: false, error: "模拟转述超时" });
  await handle({ ...job, attentionSequence: 7, message: "15 分钟无进展" }, "attention");
  assert.match([...notes.values()].at(-1).text, /15 分钟无进展/);
  assert.match(prompts.at(-1), /正在受监控.*需要关注/);
  pass("验收异常可以重试，验收有结论后由模型通知");

  const reviewSource = sliceDeclaration(source, "async function evaluateDelegation(");
  assert.match(reviewSource, /CA 报告（待核实）/);
  assert.match(reviewSource, /终端快照（待核实）/);
  assert.match(reviewSource, /tools: \["read", "bash"\]/);
  assert.match(reviewSource, /checks: checks\.map/);
  assert.match(reviewSource, /rawReply:/);
  assert.match(source, /\.slice\(0, 6000\)/);
  assert.match(source, /memory", "delegation-reviews"/);
  assert.doesNotMatch(reviewSource, /retellPrompt|retellForUser/);
  assert.doesNotMatch(source, /speakFromFacts|noticePrompt|factsFromReview/);
  const telegram = readFileSync(path.join(root, "app", "telegram-client.mjs"), "utf8");
  assert.match(telegram, /splitTelegramText\(notification\.text\)/);
  assert.match(source, /text: notification\.text/);
  pass("验收仍独立运行并落盘；终态结果进入可重试的通知队列");

  console.log(`\nPASS ${checks} report-summary checks；未启动服务、未调用模型、未写入 memory/`);
} catch (error) {
  console.error(`\nFAIL report-summary selftest（${checks} passed）`);
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
}
