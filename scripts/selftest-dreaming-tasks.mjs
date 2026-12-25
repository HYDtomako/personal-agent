import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { TaskScheduler, latestScheduledSlot } from "../src/tasks.ts";
import {
  CONTEXT_MAX_CHARS,
  PHASE1_INSTRUCTIONS,
  PHASE2_INSTRUCTIONS,
  buildPhase2Evidence,
  buildReviewArgs,
  buildSurroundingContext,
  computeScanWindow,
  filterActiveMemories,
  parseCliArgs,
  readDreamingState,
  writeDreamingState,
} from "./dreaming.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-dreaming-tasks-"));
let passed = 0;

async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok ${passed} ${name}`);
}

function makeClient() {
  const runs = [];
  const sent = [];
  const removed = [];
  return {
    runs,
    sent,
    removed,
    client: {
      async runSchedule(prompt, task) {
        runs.push({ name: task.name, prompt });
        return { ok: true, text: `done:${task.name}` };
      },
      async sendTo(text) {
        sent.push(text);
      },
      removeTask(name) {
        removed.push(name);
      },
    },
  };
}

const silentLog = () => {};

try {
  await check("latestScheduledSlot 准确计算每周与每日最近触发槽位", () => {
    // 2026-12-21 是周一，2026-12-22 是周二，2026-12-23 是周三
    const tueMorning = new Date(2026, 11, 22, 10, 0, 0, 0);
    const weekly = latestScheduledSlot(tueMorning, "21:20", [1]);
    assert.ok(weekly);
    assert.equal(weekly.cycleKey, "2026-12-21 21:20");
    assert.equal(weekly.isDaily, false);

    const monMorning = new Date(2026, 11, 21, 10, 0, 0, 0);
    const prevWeek = latestScheduledSlot(monMorning, "21:20", [1]);
    assert.ok(prevWeek);
    assert.equal(prevWeek.cycleKey, "2026-12-14 21:20");

    const dailyBefore = latestScheduledSlot(tueMorning, "21:20");
    assert.ok(dailyBefore);
    assert.equal(dailyBefore.cycleKey, "2026-12-21 21:20");
    assert.equal(dailyBefore.isDaily, true);

    const dailyAfter = latestScheduledSlot(tueMorning, "08:30");
    assert.ok(dailyAfter);
    assert.equal(dailyAfter.cycleKey, "2026-12-22 08:30");
  });

  await check("TaskScheduler 周一 21:20 错过后在周二/周三补跑，重启不重复触发，次周继续补跑", async () => {
    const stateFile = path.join(tmpDir, "weekly-state.json");
    const task = { name: "记忆周整理", time: "21:20", days: [1], enabled: true, prompt: "周整理" };

    // 1) 周二上午开机：错过本周一 21:20，应立即补跑一次并持久化状态
    let clock = new Date(2026, 11, 22, 10, 0, 0, 0);
    const first = makeClient();
    const s1 = new TaskScheduler([task], first.client, silentLog, { stateFile, now: () => clock });
    await s1.tick();
    assert.equal(first.runs.length, 1);
    assert.equal(first.sent.length, 1);
    const persisted = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(persisted["记忆周整理"].lastCycleKey, "2026-12-21 21:20");
    assert.equal(persisted["记忆周整理"].lastRunAt, clock.toISOString());

    // 同一实例再次 tick 不重复执行
    await s1.tick();
    assert.equal(first.runs.length, 1);

    // 2) 周三重启新实例加载同一 stateFile：本周期已跑过，绝不重复触发
    clock = new Date(2026, 11, 23, 18, 0, 0, 0);
    const second = makeClient();
    const s2 = new TaskScheduler([task], second.client, silentLog, { stateFile, now: () => clock });
    await s2.tick();
    assert.equal(second.runs.length, 0);

    // 3) 下周一（12-28 21:20）仍关机，下周三（12-30 09:00）开机：补跑新一周期
    clock = new Date(2026, 11, 30, 9, 0, 0, 0);
    const third = makeClient();
    const s3 = new TaskScheduler([task], third.client, silentLog, { stateFile, now: () => clock });
    await s3.tick();
    assert.equal(third.runs.length, 1);
    const persistedNext = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(persistedNext["记忆周整理"].lastCycleKey, "2026-12-28 21:20");
  });

  await check("TaskScheduler 周三首次无状态开机仍可补跑本周一错过的周任务", async () => {
    const stateFile = path.join(tmpDir, "wed-catchup-state.json");
    const task = { name: "记忆周整理", time: "21:20", days: [1], enabled: true, prompt: "周整理" };
    const wedEvening = new Date(2026, 11, 23, 17, 55, 0, 0);
    const { runs, client } = makeClient();
    const scheduler = new TaskScheduler([task], client, silentLog, { stateFile, now: () => wedEvening });
    await scheduler.tick();
    assert.equal(runs.length, 1);
    assert.equal(scheduler.getState("记忆周整理")?.lastCycleKey, "2026-12-21 21:20");
  });

  await check("TaskScheduler 首次无状态启动不触发上一周期旧槽位，避免启动风暴", async () => {
    const stateFile = path.join(tmpDir, "init-guard-state.json");
    const weekly = { name: "周任务", time: "21:20", days: [1], enabled: true, prompt: "p1" };
    const daily = { name: "日任务", time: "21:20", enabled: true, prompt: "p2" };

    // 周一上午 10:00 首次启动：周任务最近槽位是上周一（跨周），日任务最近槽位是昨天（跨日），都不应立刻补跑
    let clock = new Date(2026, 11, 21, 10, 0, 0, 0);
    const { runs, client } = makeClient();
    const scheduler = new TaskScheduler([weekly, daily], client, silentLog, { stateFile, now: () => clock });
    await scheduler.tick();
    assert.equal(runs.length, 0);

    // 到了周一 21:20 关机错过，周二 09:00 开机：两个任务都应补跑 12-21 21:20 槽位
    clock = new Date(2026, 11, 22, 9, 0, 0, 0);
    const restarted = makeClient();
    const s2 = new TaskScheduler([weekly, daily], restarted.client, silentLog, { stateFile, now: () => clock });
    await s2.tick();
    assert.deepEqual(restarted.runs.map((r) => r.name), ["周任务", "日任务"]);
  });

  await check("TaskScheduler 支持一次性 at 任务触发、移除、过期跳过与重启防重", async () => {
    const stateFile = path.join(tmpDir, "at-state.json");
    const atTask = { name: "提醒开会", at: "2026-12-22 15:00", enabled: true, prompt: "开会" };

    // 到点前不触发
    let clock = new Date(2026, 11, 22, 14, 59, 0, 0);
    const c1 = makeClient();
    const s1 = new TaskScheduler([atTask], c1.client, silentLog, { stateFile, now: () => clock });
    await s1.tick();
    assert.equal(c1.runs.length, 0);

    // 晚 5 分钟仍在 10 分钟窗口内：触发并调用 removeTask
    clock = new Date(2026, 11, 22, 15, 5, 0, 0);
    await s1.tick();
    assert.equal(c1.runs.length, 1);
    assert.deepEqual(c1.removed, ["提醒开会"]);

    // 即使重启后配置里仍残留同 at 任务，持久化状态也阻止重复触发
    clock = new Date(2026, 11, 22, 15, 7, 0, 0);
    const c2 = makeClient();
    const s2 = new TaskScheduler([atTask], c2.client, silentLog, { stateFile, now: () => clock });
    await s2.tick();
    assert.equal(c2.runs.length, 0);

    // 超过 10 分钟窗口的一次性任务不再触发
    const expiredTask = { name: "过期提醒", at: "2026-12-22 14:00", enabled: true, prompt: "已过" };
    const c3 = makeClient();
    const s3 = new TaskScheduler([expiredTask], c3.client, silentLog, { now: () => clock });
    await s3.tick();
    assert.equal(c3.runs.length, 0);
  });

  await check("TaskScheduler 省略 options 时完全向后兼容（仅内存态）", async () => {
    const { client } = makeClient();
    const legacy = new TaskScheduler([], client, silentLog);
    legacy.start();
    await legacy.tick();
    legacy.stop();
  });

  await check("dreaming 水位窗口计算、30 天钳制、非法回落与 CLI 参数覆盖", () => {
    const now = new Date("2026-12-23T10:00:00.000Z");

    // 1) 无状态 -> 默认回看 7 天
    const def = computeScanWindow({ now, state: null });
    assert.equal(def.source, "default");
    assert.equal(def.start.toISOString(), "2026-12-16T10:00:00.000Z");
    assert.equal(def.end.toISOString(), now.toISOString());

    // 2) 正常水位（如 12 天前，避免漏扫）-> 直接接续 lastScannedUntil
    const resumed = computeScanWindow({
      now,
      state: { lastScannedUntil: "2026-12-11T08:00:00.000Z", lastReport: "r.json" },
    });
    assert.equal(resumed.source, "state");
    assert.equal(resumed.clamped, false);
    assert.equal(resumed.start.toISOString(), "2026-12-11T08:00:00.000Z");

    // 3) 水位超过 30 天 -> 钳制到 now - 30d
    const clamped = computeScanWindow({
      now,
      state: { lastScannedUntil: "2026-10-01T00:00:00.000Z" },
    });
    assert.equal(clamped.source, "state-clamped");
    assert.equal(clamped.clamped, true);
    assert.equal(clamped.start.toISOString(), "2026-11-23T10:00:00.000Z");

    // 4) 非法或未来时间戳 -> 安全回落默认 7 天
    const invalid = computeScanWindow({ now, state: { lastScannedUntil: "not-a-date" } });
    assert.equal(invalid.source, "default");
    const future = computeScanWindow({ now, state: { lastScannedUntil: "2027-01-01T00:00:00.000Z" } });
    assert.equal(future.source, "default");

    // 5) CLI --from / --days / --dry-run 解析与覆盖
    const fromCli = parseCliArgs(["--from", "2026-12-01T00:00:00.000Z", "--dry-run"]);
    assert.equal(fromCli.dryRun, true);
    const fromWin = computeScanWindow({ now, state: { lastScannedUntil: "2026-12-20T00:00:00.000Z" }, from: fromCli.from });
    assert.equal(fromWin.source, "cli-from");
    assert.equal(fromWin.start.toISOString(), "2026-12-01T00:00:00.000Z");

    const daysCli = parseCliArgs(["--days=14"]);
    const daysWin = computeScanWindow({ now, days: daysCli.days });
    assert.equal(daysWin.source, "cli-days");
    assert.equal(daysWin.start.toISOString(), "2026-12-09T10:00:00.000Z");

    assert.throws(() => parseCliArgs(["--from", "2026-12-01T00:00:00Z", "--days", "3"]));
    assert.throws(() => parseCliArgs(["--days", "0"]));
  });

  await check("dreaming 水位状态文件原子读写与损坏兜底", () => {
    const stateFile = path.join(tmpDir, "dreaming", "state.json");
    assert.equal(readDreamingState(stateFile), null);
    writeDreamingState(stateFile, {
      lastScannedUntil: "2026-12-23T10:00:00.000Z",
      lastReport: "memory/dreaming/report.json",
    });
    assert.deepEqual(readDreamingState(stateFile), {
      lastScannedUntil: "2026-12-23T10:00:00.000Z",
      lastReport: "memory/dreaming/report.json",
    });
    fs.writeFileSync(stateFile, "{corrupt", "utf8");
    assert.equal(readDreamingState(stateFile), null);
  });

  await check("dreaming Phase 1 & Phase 2 上下文提取含前后轮、角色标签、时间戳及长度裁剪", () => {
    const longText = "甲".repeat(CONTEXT_MAX_CHARS + 80);
    const rows = [
      { id: "m1", role: "user", t: "2026-12-22T10:00:00.000Z", text: "帮我看看周报任务" },
      { id: "m2", role: "assistant", t: "2026-12-22T10:00:10.000Z", text: longText },
      { id: "m3", role: "user", t: "2026-12-22T10:01:00.000Z", text: "不用做了，这个你别管了" },
      { id: "m4", role: "assistant", t: "2026-12-22T10:01:05.000Z", text: "好的，已取消本次周报任务。" },
      { id: "m5", role: "user", t: "2026-12-22T10:02:00.000Z", text: "继续看下一个" },
      { id: "m6", role: "assistant", t: "2026-12-22T10:02:10.000Z", text: "收到" },
    ];

    const ctx = buildSurroundingContext(rows, "m3");
    assert.equal(ctx.before.length, 2);
    assert.equal(ctx.after.length, 2);
    assert.deepEqual(ctx.before.map((x) => x.role), ["user", "assistant"]);
    assert.deepEqual(ctx.after.map((x) => x.role), ["assistant", "user"]);
    assert.equal(ctx.before[0].t, "2026-12-22T10:00:00.000Z");
    assert.equal(ctx.before[1].text.length, CONTEXT_MAX_CHARS + 1);
    assert.ok(ctx.before[1].text.endsWith("…"));

    // 边界消息：第一条无 before，最后一条无 after
    assert.equal(buildSurroundingContext(rows, "m1").before.length, 0);
    assert.equal(buildSurroundingContext(rows, "m1").after.length, 2);
    assert.equal(buildSurroundingContext(rows, "m6").after.length, 0);

    // Phase 2 evidence 必须附带 surroundingContext，不能把短句剥离成孤立文本
    const usersById = new Map(rows.filter((r) => r.role === "user").map((r) => [r.id, r]));
    const indexById = new Map(rows.map((r, i) => [r.id, i]));
    const evidence = buildPhase2Evidence(
      [{ memoryId: "mem-1", messageId: "m3", current: "每周帮用户写周报", suggestion: "不再需要周报", quote: "不用做了，这个你别管了", time: "2026-12-22T10:01:00.000Z" }],
      usersById,
      rows,
      indexById,
    );
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].userText, "不用做了，这个你别管了");
    assert.equal(evidence[0].userMessage.role, "user");
    assert.equal(evidence[0].surroundingContext.before.length, 2);
    assert.equal(evidence[0].surroundingContext.before[1].role, "assistant");
    assert.equal(evidence[0].surroundingContext.after[0].role, "assistant");

    // 提示词明确区分上下文理解与事实证据
    assert.match(PHASE1_INSTRUCTIONS, /assistant.*仅.*理解/);
    assert.match(PHASE1_INSTRUCTIONS, /绝不能/);
    assert.match(PHASE2_INSTRUCTIONS, /surroundingContext/);
    assert.match(PHASE2_INSTRUCTIONS, /assistant.*仅.*理解/);
  });

  await check("dreaming 移除 --thinking off、沿用配置 thinking，并跳过 legacy profile/context", () => {
    const argsWithThinking = buildReviewArgs(
      { args: ["cli.js"], thinking: "high", defaultModel: "deepseek-flash", models: { "deepseek-flash": "deepseek-flash" } },
      "sys",
    );
    assert.ok(!argsWithThinking.includes("off"));
    const idx = argsWithThinking.indexOf("--thinking");
    assert.ok(idx >= 0 && argsWithThinking[idx + 1] === "high");

    const argsDefault = buildReviewArgs({ args: ["cli.js"] }, "sys");
    assert.ok(!argsDefault.includes("--thinking"));

    const active = filterActiveMemories([
      { id: "1", kind: "profile", text: "旧规则" },
      { id: "2", kind: "taste", text: "简洁回复" },
      { id: "3", kind: "memory", text: "配置信息" },
      { id: "4", kind: "project", text: "项目状态" },
      { id: "5", kind: "context", text: "旧短期进展" },
    ]);
    assert.deepEqual(active.map((e) => e.id), ["2", "3", "4"]);
  });

  await check("dreaming.mjs --dry-run 可直接 CLI 运行且不修改状态文件或报告", () => {
    const projectRoot = path.resolve(import.meta.dirname, "..");
    const stateFile = path.join(projectRoot, "memory", "dreaming", "state.json");
    const existedBefore = fs.existsSync(stateFile);
    const stdout = execFileSync(process.execPath, [path.join(projectRoot, "scripts", "dreaming.mjs"), "--dry-run"], {
      cwd: projectRoot,
      encoding: "utf8",
    });
    const out = JSON.parse(stdout.trim());
    assert.equal(out.dryRun, true);
    assert.ok(Number.isFinite(Date.parse(out.from)));
    assert.ok(Number.isFinite(Date.parse(out.until)));
    assert.equal(typeof out.userMessages, "number");
    assert.equal(fs.existsSync(stateFile), existedBefore);
  });

  console.log(`PASS all ${passed} dreaming & tasks selftests`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
