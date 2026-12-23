import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * 定时任务触发器：每天/每周 HH:MM（或一次性 at）触发一个 pi 提示词任务，输出发到指定目标。
 *
 * 优先级：定时任务以 priority:"scheduled" 进入执行队列——交互任务（用户消息）永远优先，
 * 只有没有交互任务排队时定时任务才会启动（见 runner 的双通道 pump）。
 *
 * 持久化与补跑：
 * - 可通过 options.stateFile 持久化各任务最近一次触发记录（lastRunAt / lastCycleKey），
 *   进程重启后仍知道本周期是否已执行。
 * - 周期任务（time + 可选 days）若因关机或停服错过触发时刻，启动/tick 会计算最近一次
 *   已过去的计划触发槽位（<= now），若该槽位尚未执行则补跑一次，不再因超过 10 分钟永久丢弃。
 * - 首次无状态启动时，仅补跑当前周期（每日任务限当日，周/多日任务限本周周一至周日）已过去的槽位，
 *   对更早周期的旧槽位只写入水位基线，避免首次上线产生补跑风暴。
 * - 一次性任务（at）保留 10 分钟补发窗口并在触发后移除，同时记录状态防止重启重复触发。
 *
 * 定时任务与交互消息使用同一套工具（本地读写/命令 + 联网、记忆等全部可用）。
 */
export interface ScheduledTask {
  name: string;
  /** 每日/每周触发时刻 HH:MM（与 at 二选一） */
  time?: string;
  /** 一次性触发时刻 "YYYY-MM-DD HH:MM"（触发后自动移除） */
  at?: string;
  days?: number[]; // 1-7（周一=1）；配合 time 使用，缺省=每天
  enabled?: boolean;
  /** 先运行本地 dreaming 核对，再把本轮报告交给任务。 */
  dreaming?: boolean;
  prompt: string;
}

export interface TaskClient {
  runSchedule(prompt: string, task: ScheduledTask): Promise<{ ok: boolean; text: string }>;
  /** 结果的去向：本地 GUI 的对话记录 */
  sendTo(text: string): Promise<void>;
  /** 一次性任务触发后，从配置中移除（由主程序实现） */
  removeTask?(name: string): Promise<void> | void;
}

export interface TaskRunState {
  lastRunAt: string;
  lastCycleKey?: string;
}

export interface TaskSchedulerOptions {
  /** 可选：持久化各任务执行状态的 JSON 文件路径；缺省时仅保留内存态（向后兼容）。 */
  stateFile?: string;
  /** 可选：时钟函数（用于确定性测试，默认 () => new Date()）。 */
  now?: () => Date;
  /** 可选：轮询周期毫秒数（默认 20_000）。 */
  tickMs?: number;
}

export interface ScheduledSlot {
  slotDate: Date;
  cycleKey: string;
  isDaily: boolean;
}

const FIRE_GRACE_MIN = 10; // 一次性 at 任务错过正点后的补发窗口
const TICK_MS = 20_000;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function localYmd(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function localSlotKey(date: Date): string {
  return `${localYmd(date)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 返回周一=1..周日=7。 */
function weekdayMon1(date: Date): number {
  return ((date.getDay() - 1 + 7) % 7) + 1;
}

/** 返回所在自然周（周一 00:00）的本地日期标识 YYYY-MM-DD。 */
function localWeekKey(date: Date): string {
  const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate() - (weekdayMon1(date) - 1), 0, 0, 0, 0);
  return localYmd(monday);
}

/** 解析 "YYYY-MM-DD HH:MM" 为本地时间戳；失败返回 NaN。 */
function parseAt(at: string): number {
  const m = at.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})[\sT](\d{1,2}):(\d{2})$/);
  if (!m) return NaN;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0).getTime();
}

/** 解析 "HH:MM"；非法返回 null。 */
function parseTimeHm(time: string): { hh: number; mm: number } | null {
  const m = time.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return { hh, mm };
}

/**
 * 计算周期任务（time + 可选 days）在 `now` 及之前最近一次应触发的本地时间槽。
 */
export function latestScheduledSlot(now: Date, time: string, days?: number[]): ScheduledSlot | null {
  const parsed = parseTimeHm(time);
  if (!parsed) return null;
  let allowed: Set<number>;
  let isDaily: boolean;
  if (days === undefined) {
    allowed = new Set([1, 2, 3, 4, 5, 6, 7]);
    isDaily = true;
  } else {
    allowed = new Set(days.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7));
    if (allowed.size === 0) return null;
    isDaily = allowed.size === 7;
  }

  const nowMs = now.getTime();
  for (let offset = 0; offset <= 7; offset++) {
    const candidate = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - offset,
      parsed.hh,
      parsed.mm,
      0,
      0,
    );
    if (allowed.has(weekdayMon1(candidate)) && candidate.getTime() <= nowMs) {
      return { slotDate: candidate, cycleKey: localSlotKey(candidate), isDaily };
    }
  }
  return null;
}

/** 首次无记录启动时，判断该槽位是否属于“当前周期”（每日=当日，每周/多日=本周周一至周日）。 */
function isWithinCurrentCycle(slot: ScheduledSlot, now: Date): boolean {
  if (slot.isDaily) return localYmd(slot.slotDate) === localYmd(now);
  return localWeekKey(slot.slotDate) === localWeekKey(now);
}

export class TaskScheduler {
  private tasks: ScheduledTask[];
  private readonly client: TaskClient;
  private readonly log: (...a: unknown[]) => void;
  private readonly stateFile?: string;
  private readonly now: () => Date;
  private readonly tickMs: number;
  private state = new Map<string, TaskRunState>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    tasks: ScheduledTask[],
    client: TaskClient,
    log: (...a: unknown[]) => void,
    options?: TaskSchedulerOptions,
  ) {
    this.tasks = tasks;
    this.client = client;
    this.log = log;
    this.stateFile = options?.stateFile;
    this.now = options?.now ?? (() => new Date());
    this.tickMs = options?.tickMs ?? TICK_MS;
    this.loadState();
  }

  start(): void {
    const enabled = this.tasks.filter((t) => t.enabled !== false);
    if (this.timer) clearInterval(this.timer);
    if (enabled.length === 0) {
      this.log("[tasks] 无启用的定时任务");
      this.timer = null;
      return;
    }
    this.log("[tasks] 已注册定时任务:", enabled.map((t) => `${t.name}@${t.time ?? t.at}`).join(", "));
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, this.tickMs);
    this.timer.unref();
  }

  /** 热更新任务列表（task_manage 工具写入配置后由主程序调用），无需重启。 */
  setTasks(tasks: ScheduledTask[]): void {
    this.tasks = tasks;
    this.start();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 读取内存中的任务运行状态快照（用于测试或诊断）。 */
  getState(name: string): TaskRunState | undefined {
    const entry = this.state.get(name);
    return entry ? { ...entry } : undefined;
  }

  private loadState(): void {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    try {
      const raw = JSON.parse(readFileSync(this.stateFile, "utf8")) as Record<string, unknown>;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      for (const [name, value] of Object.entries(raw)) {
        if (!value || typeof value !== "object") continue;
        const record = value as Record<string, unknown>;
        if (typeof record.lastRunAt !== "string" || !Number.isFinite(Date.parse(record.lastRunAt))) continue;
        this.state.set(name, {
          lastRunAt: record.lastRunAt,
          ...(typeof record.lastCycleKey === "string" ? { lastCycleKey: record.lastCycleKey } : {}),
        });
      }
    } catch (err) {
      this.log("[tasks] 读取任务状态文件失败，忽略旧状态:", err instanceof Error ? err.message : err);
    }
  }

  private saveState(): void {
    if (!this.stateFile) return;
    try {
      mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const payload: Record<string, TaskRunState> = {};
      for (const [name, entry] of this.state.entries()) {
        payload[name] = entry;
      }
      const tmp = `${this.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
      renameSync(tmp, this.stateFile);
    } catch (err) {
      this.log("[tasks] 保存任务状态文件失败:", err instanceof Error ? err.message : err);
    }
  }

  private recordState(name: string, runState: TaskRunState): void {
    this.state.set(name, runState);
    this.saveState();
  }

  /** 检查并触发到点或需要补跑的任务（同一时刻不会重入）。 */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      const nowMs = now.getTime();
      const snapshot = [...this.tasks];

      for (const task of snapshot) {
        if (task.enabled === false) continue;

        // ① 一次性任务：at 指定具体时刻，10 分钟窗口内触发并自动移除
        if (task.at) {
          const atMs = parseAt(task.at);
          if (isNaN(atMs)) continue;
          const lateMin = (nowMs - atMs) / 60000;
          if (lateMin < 0 || lateMin >= FIRE_GRACE_MIN) continue;
          const atKey = `at:${task.at}`;
          if (this.state.get(task.name)?.lastCycleKey === atKey) continue;
          // 先落盘再执行，防止执行中崩溃导致重启死循环重试
          this.recordState(task.name, { lastRunAt: now.toISOString(), lastCycleKey: atKey });
          this.log(`[tasks] 触发一次性任务: ${task.name}（${task.at}）`);
          await this.fire(task);
          await this.client.removeTask?.(task.name);
          continue;
        }

        // ② 每日/每周任务：time + 可选 days，支持离线错过后的周期内补跑
        if (!task.time) continue;
        const slot = latestScheduledSlot(now, task.time, task.days);
        if (!slot) continue;

        const prev = this.state.get(task.name);
        if (prev) {
          const prevMs = Date.parse(prev.lastRunAt);
          if (prev.lastCycleKey === slot.cycleKey || (Number.isFinite(prevMs) && prevMs >= slot.slotDate.getTime())) {
            continue;
          }
        } else if (!isWithinCurrentCycle(slot, now)) {
          // 首次无记录且最近槽位属于上一周期（例如周一上午首次启动周一晚任务、或上午新增晚间每日任务）：
          // 不触发过期旧周期，写下水位基线，等本周期到点（或错过后）再触发。
          this.recordState(task.name, { lastRunAt: now.toISOString(), lastCycleKey: slot.cycleKey });
          continue;
        }

        const isCatchUp = nowMs - slot.slotDate.getTime() >= FIRE_GRACE_MIN * 60_000;
        // 先持久化状态再触发，避免长任务期间进程异常重启导致重复补跑
        this.recordState(task.name, { lastRunAt: now.toISOString(), lastCycleKey: slot.cycleKey });
        this.log(
          isCatchUp
            ? `[tasks] 补跑错过的定时任务: ${task.name}（原定 ${slot.cycleKey}）`
            : `[tasks] 触发定时任务: ${task.name}`,
        );
        await this.fire(task);
      }
    } finally {
      this.ticking = false;
    }
  }

  /** 执行任务并把结果写进对话记录。 */
  private async fire(task: ScheduledTask): Promise<void> {
    try {
      const result = await this.client.runSchedule(task.prompt, task);
      if (result.ok) await this.client.sendTo(result.text);
      else await this.client.sendTo(`定时任务「${task.name}」执行失败：${result.text.slice(0, 200)}`);
    } catch (err) {
      this.log(`[tasks] ${task.name} 执行异常:`, err instanceof Error ? err.message : err);
    }
  }
}
