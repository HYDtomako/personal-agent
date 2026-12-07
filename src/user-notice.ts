/** 根据运行和验收记录生成用户回执，发送由持久通知队列负责。 */

import type { DelegationJob } from "./delegations.ts";

export const RETELL_MAX = 480;
const TASK_RESULT_MAX = 160;
const workerNames = new Map([["codex", "Codex"], ["claude", "Claude Code"], ["kimi", "Kimi Code"]]);

/** 历史占位句。只用于识别并丢掉，不再发给用户。 */
const PLACEHOLDER_COPY = "事情已经收尾，通知没写出来，细节在验收文件里。";

export interface RetellInput {
  task: string;
  status: string;
  conversation?: boolean;
  launchPhase?: DelegationJob["launchPhase"];
  report?: unknown;
  acceptance?: { verdict?: string; summary?: string };
  note?: string;
  /** 只写进失败日志，不进提示词。 */
  jobId?: string;
}

export function conversationFailureNotice(error?: string, model?: unknown): string {
  const problem = error ?? "";
  if (/\b402\b|insufficient[_ ]balance/i.test(problem)) {
    const provider = typeof model === "string" && /(?:^|\/)deepseek(?:[-/]|$)/i.test(model) ? "DeepSeek API" : "模型 API";
    return `PA 这轮没能回复，${provider} 余额不足（402）。`;
  }
  const status = /^模型服务返回错误：(?:HTTP\s+)?([45]\d\d)\b/i.exec(problem)?.[1];
  if (status) return `PA 本轮没能回复，模型服务返回 HTTP ${status}。`;
  if (problem.startsWith("模型服务返回错误")) return "PA 本轮没能回复，模型服务报错。错误详情已记录。";
  if (problem === "pi 未返回答复") return "PA 本轮没能回复，模型没有返回正文。";
  if (problem === "模型请求已中断" || problem.startsWith("PA 本轮已取消")) return "PA 本轮请求已中断。";
  if (problem.startsWith("pi 处理超时")) return "PA 本轮处理超时。";
  const exitCode = /^pi 执行失败: 退出码 (-?\d+)$/.exec(problem)?.[1];
  if (exitCode) return `PA 本轮没能回复，执行进程退出（退出码 ${exitCode}）。`;
  return "PA 本轮处理失败。错误详情已记录。";
}

/** 仅在启动原因已知、无法采用模型回执时生成一句提示。 */
export function startupFailureNotice(job: Pick<DelegationJob, "name" | "worker" | "status" | "startupBlocker" | "cwd" | "executionCwd">): string {
  if (job.status !== "failed") return "";
  const worker = workerNames.get(job.worker) ?? job.worker;
  const label = `后台任务 ${job.name}`;
  switch (job.startupBlocker) {
    case "folder-trust":
    case "codex-folder-trust":
      return `${label} 未投递，${worker} 启动时要求确认是否信任 ${job.executionCwd ?? job.cwd}。`;
    case "authentication":
      return `${label} 未投递，${worker} 启动时要求登录或检查 API 凭据。`;
    case "approval":
    case "hook-trust":
      return `${label} 未投递，${worker} 启动时需要你确认。`;
    case "balance":
      return `${label} 没有发出，${worker} 提示模型 API 余额不足。`;
    default:
      return "";
  }
}

const launchStages: Readonly<Partial<Record<string, string>>> = {
  reserved: "启动后台执行环境",
  preparing_files: "准备项目文件",
  prepared_files: "准备启动执行器",
  creating: "创建终端工作区",
  created: "准备启动执行器",
  starting_agent: "启动执行器",
};

export function delegationFallbackNotice(name: string, phase: string | undefined, input: Pick<RetellInput, "status" | "acceptance">): string {
  const label = `后台任务 ${name}`;
  if (input.status === "cancelled") return `${label} 已取消。`;
  if (input.status === "failed" || input.status === "timed_out") {
    const result = input.status === "failed" ? "失败" : "超时";
    if (phase === "prompting") return `${label} 投递${result}，指令是否送达尚未确认。`;
    const stage = phase && Object.hasOwn(launchStages, phase) ? launchStages[phase] : undefined;
    if (stage) return `${label} 在${stage}时${result}，指令尚未发出。`;
    return `${label} 执行${result}。`;
  }
  if (input.acceptance?.verdict === "passed") return `${label} 已结束，验收通过。`;
  if (input.acceptance?.verdict === "failed") return `${label} 已结束，验收未通过。`;
  return `${label} 已结束，验收尚未确认。`;
}

/** 只接受用户自己的私聊 id。群（负数）和白名单外的 id 都不用。 */
export function telegramPrivateChatId(
  allowFrom: readonly (string | number)[] = [],
  source?: { channel?: string; chatId?: string },
): string {
  const ids = allowFrom.map((id) => String(id).trim()).filter((id) => /^[1-9]\d*$/.test(id));
  const fromJob = source?.channel === "telegram" ? String(source.chatId ?? "") : "";
  if (fromJob && ids.includes(fromJob)) return fromJob;
  return ids[0] ?? "";
}

/** 检查模型草稿。send 为 false 时丢弃这份草稿。 */
export function noticeSendDecision(text: string, raw: string[] = [], shortResult = false): { send: boolean; text: string; detail: string } {
  if (shortResult) {
    const body = text.trim();
    const sentences = body.split(/[。！？!?]+/).filter((part) => part.trim());
    if (length(body) > TASK_RESULT_MAX || sentences.length > 2 || /[\r\n]/.test(body)) {
      return { send: false, text: "", detail: "result-too-long" };
    }
  }
  const accepted = acceptUserCopy(text, raw);
  if (!accepted) return { send: false, text: "", detail: userCopyRejectDetail(text, raw) ?? "rejected" };
  return { send: true, text: accepted, detail: "" };
}

const length = (value: string) => [...value].length;

function clipParagraph(value: string): string {
  const text = value.replace(/\n{3,}/g, "\n\n").trim();
  if (length(text) <= RETELL_MAX) return text;
  const head = [...text].slice(0, RETELL_MAX).join("");
  const end = Math.max(head.lastIndexOf("。"), head.lastIndexOf("！"), head.lastIndexOf("？"));
  if (end < 8) return "";
  return head.slice(0, end + 1).trim();
}

function pastedFrom(text: string, raw: string[]): boolean {
  const flat = text.replace(/\s+/g, "");
  for (const source of raw) {
    const compact = String(source ?? "").replace(/\s+/g, "");
    if (compact.length >= 24 && (flat === compact || flat.includes(compact))) return true;
    if (compact.length < 40) continue;
    for (let i = 0; i + 40 <= compact.length; i += 8) {
      if (flat.includes(compact.slice(i, i + 40))) return true;
    }
  }
  return false;
}

function oneLine(value: string, limit: number): string {
  const body = String(value ?? "").replace(/\s+/g, " ").trim();
  const count = [...body].length;
  if (!body) return "";
  if (count <= limit) return body;
  return `${[...body].slice(0, limit).join("")}…(共${count}字)`;
}

/** 被丢掉的转述草稿，压成一行，便于写进 server.log。 */
export function summarizeDiscardedCopy(text: string, limit = 400): string {
  return oneLine(text, limit) || "(空)";
}

/** 转述没有发给用户时的一行日志。reason 区分调用失败、过滤拒绝和异常。 */
export function retellFallbackRecord(input: {
  reason: "call-failure" | "filter-rejection" | "exception";
  detail: string;
  draft?: string;
  jobId?: string;
}): string {
  const job = input.jobId ? ` job=${oneLine(input.jobId, 80)}` : "";
  const detail = oneLine(input.detail, 300) || "(无)";
  return `[notify] 转述未采用 reason=${input.reason}${job} detail=${detail} draft=${summarizeDiscardedCopy(input.draft ?? "")}`;
}

const PATH_TOKEN = /(?:[A-Za-z]:[\\/][^\s，。；、]+|[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+)/g;

/** 连着堆三四条路径才像清单。白话里点到一两个文件名仍然要发。 */
function stackedPathDump(body: string): boolean {
  return (body.match(PATH_TOKEN)?.length ?? 0) >= 3;
}

/** 返回 null 表示这段话可以发给用户。工具名、配置文件名写在白话里不算拒绝。 */
export function userCopyRejectDetail(text: string, raw: string[] = []): string | null {
  const body = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (!body) return "empty";
  if (body.includes(PLACEHOLDER_COPY)) return "placeholder";
  if (!/[\u4e00-\u9fff]/.test(body)) return "no-han";
  if (/```/.test(body)) return "code-fence";
  if (/[{}`]/.test(body)) return "code-markup";
  if (/https?:/i.test(body)) return "url";
  if (stackedPathDump(body)) return "path-dump";
  if (/原先[\s\S]{0,40}。现在[\s\S]{0,40}。做了/.test(body)) return "template";
  if (pastedFrom(body, raw)) return "pasted";
  if (!clipParagraph(body)) return "no-sentence";
  return null;
}

/** 合格的模型草稿保留原文。不合格时返回空字符串。 */
export function acceptUserCopy(text: string, raw: string[] = []): string {
  const body = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (userCopyRejectDetail(body, raw)) return "";
  return clipParagraph(body);
}

export function retellPrompt(input: RetellInput): string {
  if (input.conversation) {
    return [
      "你是 PA。处理用户的这轮请求时出了问题。用一两句话说明发生了什么、当前进度和用户需要做什么。主服务负责投递。",
      "只使用下面的记录。有些结果可能尚未确认，请如实说明。不要重跑任务、发消息或贴原始错误日志。",
      `用户请求：${input.task.slice(0, 2000)}`,
      `失败记录：${input.note ?? ""}`,
    ].join("\n");
  }
  if (input.status === "needs_attention") {
    return [
      "你是 PA。用一两句话告诉用户这项正在受监控的后台任务需要关注的原因，以及是否需要用户处理。主服务负责投递。",
      "只转述已知状态，无法核实的原因保持未知。不要宣称任务已经结束，不要重复发送。",
      `用户要办的事：${input.task.slice(0, 2000)}`,
      `监控记录：${input.note ?? ""}`,
    ].join("\n");
  }
  const report = input.report == null ? "" : JSON.stringify(input.report).slice(0, 8000);
  const verdict = input.acceptance?.verdict === "passed" || input.acceptance?.verdict === "failed" || input.acceptance?.verdict === "unverified"
    ? input.acceptance.verdict
    : "";
  const summary = String(input.acceptance?.summary ?? "").slice(0, 2000);
  const phase = input.launchPhase;
  const delivery = phase === "prompting" ? "投递发生异常，指令是否送达尚未确认"
    : phase === "submitted" ? "指令已发出"
    : phase ? `指令尚未发出，停在${launchStages[phase] ?? "启动阶段"}` : "";
  return [
    "你是 PA。写一条后台任务结果通知，主服务负责投递。",
    `用一两句白话说清是哪件事、结果和最关键的原因，最多 ${TASK_RESULT_MAX} 字。把结果和原因放在第一句。只有确实需要用户操作时才加一句。`,
    "跳过未执行的检查、未改动的文件、缺失的报告，以及无需用户操作的事项。无需重复任务要求、罗列过程或引用原始日志。",
    "取消、失败或超时就报实际终态。指令送达不确定时保留不确定性。验收只按已核实的结论表述，重要时带一句。",
    `任务状态：${input.status}`,
    `用户要办的事：${String(input.task ?? "").slice(0, 2000)}`,
    delivery ? `执行阶段：${delivery}` : "",
    report ? `CA 交付：${report}` : "",
    verdict ? `独立验收：${verdict}${summary ? `。${summary}` : ""}` : "",
    input.note ? `状态记录：${input.note}` : "",
  ].filter(Boolean).join("\n");
}

function attentionHint(message?: string): string {
  const fallback = "连续一段时间未观察到进展";
  const raw = String(message ?? "").replace(/\s+/g, " ").trim();
  if (!raw) return fallback;
  if (length(raw) > 100) return fallback;
  if (/[{}`]|CA 自述|终端快照|```|https?:|[/\\]|node_modules|\b(?:npx|npm|tsc|PID)\b/i.test(raw)) return fallback;
  if (/[A-Za-z]:[\\/]|[/\\][\w./\\-]+/.test(raw)) return fallback;
  return raw;
}

export function attentionNotice(name: string, message?: string): string {
  const hint = attentionHint(message).replace(/[。！？]+$/, "");
  return `后台任务 ${name} 需要关注，${hint}。`;
}
