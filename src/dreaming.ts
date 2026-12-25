import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Runs the read-only review and returns the exact report for this scheduled run. */
export async function prepareDreamingPrompt(root: string, prompt: string): Promise<{
  prompt: string;
  report: string;
  candidates: number;
}> {
  const started = Date.now();
  const { stdout } = await run(process.execPath, [path.join(root, "scripts", "dreaming.mjs")], {
    cwd: root, windowsHide: true, encoding: "utf8", maxBuffer: 256 * 1024,
  });
  const result = JSON.parse(stdout) as { report?: string; candidates?: number };
  if (!result?.report || typeof result.report !== "string") throw new Error("dreaming 没有返回报告路径");
  const report = path.resolve(root, result.report);
  const directory = path.resolve(root, "memory", "dreaming");
  if (path.dirname(report) !== directory || path.extname(report) !== ".json") {
    throw new Error("dreaming 返回的报告路径无效");
  }

  const data = JSON.parse(await readFile(report, "utf8")) as {
    mode?: string;
    until?: string;
    candidates?: unknown[];
  };
  const reviewedAt = Date.parse(data?.until ?? "");
  if (data?.mode !== "review-only" || !Number.isFinite(reviewedAt) || reviewedAt < started
    || !Array.isArray(data.candidates) || data.candidates.length !== result.candidates) {
    throw new Error("dreaming 未返回本轮完整报告");
  }

  const reportPath = JSON.stringify(report.split(path.sep).join("/"));
  return {
    report,
    candidates: data.candidates.length,
    prompt: `[本轮 dreaming 报告]\n路径：${reportPath}\n通过复核的纠错候选：${data.candidates.length} 条。先读这个报告，只把 candidates 当纠错候选。\n\n${prompt}`,
  };
}
