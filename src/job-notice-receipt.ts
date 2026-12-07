import { createHash } from "node:crypto";
import type { DelegationJob } from "./delegations.ts";
import { attentionNotice, delegationFallbackNotice, startupFailureNotice } from "./user-notice.ts";

type NoticeEvent = "terminal" | "attention";
type JobSnapshot = DelegationJob & { reviewStatus?: string; delivery?: { state?: string } };

export interface JobNoticeReceipt {
  key: string;
  text: string;
  cancelled?: true;
}

export function jobNoticeId(job: DelegationJob, event: NoticeEvent): string {
  const stamp = event === "attention" ? String(job.attentionSequence ?? job.attentionAt ?? job.lastProgressAt ?? job.createdAt) : "terminal";
  return `job:${job.id}:${event}:${stamp}${event === "terminal" && job.deliveryManaged ? `:delivery-${job.deliveryAttempt ?? 0}` : ""}`;
}

/** Publish a short statement only when it covers the actual notice, including its actionable state. */
export function jobNoticeReceipt(job: JobSnapshot): JobNoticeReceipt | undefined {
  const event = job.status === "needs_attention" ? "attention" : "terminal";
  let text: string;
  if (event === "attention") {
    if (!job.attentionAt || !job.message) return;
    text = attentionNotice(job.name, job.message);
    if (!text.includes(job.message.trim().replace(/[。！？]+$/, ""))) return;
  } else {
    if (!job.finishedAt || job.cleanupPending || job.cleanupError || job.deliveryHold) return;
    if (job.status === "completed") {
      if (job.reviewStatus !== "passed" || (job.deliveryManaged && !["verified", "cleaned"].includes(job.delivery?.state ?? ""))) return;
      text = delegationFallbackNotice(job.name, job.launchPhase, { status: job.status, acceptance: { verdict: "passed" } });
    } else if (job.status === "cancelled" || job.status === "timed_out") {
      text = delegationFallbackNotice(job.name, job.launchPhase, { status: job.status });
    } else if (job.status === "failed") {
      // An unclassified failure may have important details. Keep its normal notice.
      text = startupFailureNotice(job) || (job.launchPhase === "prompting" ? delegationFallbackNotice(job.name, job.launchPhase, { status: job.status }) : "");
      if (!text) return;
    } else return;
  }
  const key = createHash("sha256").update(JSON.stringify([jobNoticeId(job, event), job.status, job.message, text])).digest("hex");
  return { key, text, ...(job.status === "cancelled" ? { cancelled: true } : {}) };
}

export function readJobNoticeReceipts(details: unknown): JobNoticeReceipt[] {
  if (!details || typeof details !== "object") return [];
  const value = details as { noticeReceipt?: unknown; jobs?: unknown };
  const candidates = [value.noticeReceipt, ...(Array.isArray(value.jobs) ? value.jobs.slice(0, 100).map((job) => job?.noticeReceipt) : [])];
  return candidates.filter((candidate): candidate is JobNoticeReceipt => {
    if (!candidate || typeof candidate !== "object") return false;
    const item = candidate as Partial<JobNoticeReceipt>;
    return typeof item.key === "string" && /^[a-f0-9]{64}$/.test(item.key) && typeof item.text === "string" && item.text.length > 0 && item.text.length <= 2000;
  });
}

/** Match complete, confirmed result statements. A request to cancel or a tentative status is not coverage. */
export function coveredJobNotices(reply: string, receipts: JobNoticeReceipt[], cancellation?: JobNoticeReceipt): string[] {
  const normalize = (text: string) => text.replace(/[*`]/g, "").replace(/\s+/g, "").trim();
  const statements = new Set(reply.split(/[。！？!?\r\n]+/).map(normalize));
  const covered = receipts.filter((receipt) => {
    const parts = receipt.text.split(/[。！？!?\r\n]+/).map(normalize).filter(Boolean);
    return parts.length > 0 && parts.every((part) => statements.has(part));
  });
  if (cancellation?.cancelled && ["已取消", "任务已取消", "该任务已取消", "已取消该任务", "已经取消了"].some((text) => statements.has(text))) covered.push(cancellation);
  return [...new Set(covered.map((receipt) => receipt.key))];
}
