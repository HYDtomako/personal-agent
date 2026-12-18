import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareDreamingPrompt } from "../src/dreaming.ts";
import { ChatStore } from "../src/store.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pa-dreaming-selftest-"));
assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
const messages = Array.from({ length: 5001 }, (_, index) => JSON.stringify({
  id: `message-${index}`, role: "user", text: `原话 ${index}`, t: "2026-12-01T00:00:00Z",
}));
const raw = messages.join("\n") + "\n";

try {
  const dir = path.join(root, "chat");
  const live = path.join(dir, "chat.jsonl");
  const archive = path.join(dir, "archive");
  const store = new ChatStore(live);
  fs.writeFileSync(live, raw);
  assert.equal(store.compact(), true);
  const [segment] = fs.readdirSync(archive);
  assert.equal(fs.readFileSync(path.join(archive, segment), "utf8") + fs.readFileSync(live, "utf8"), raw);
  assert.equal(store.all().length, 2000);
  assert.equal(store.compact(), false);
  store.clear();
  assert.equal(fs.existsSync(live), false);
  assert.equal(fs.readdirSync(archive).length, 2);
  console.log("PASS 先归档，再裁剪或开启新对话");

  const blockedDir = path.join(root, "blocked");
  const blocked = path.join(blockedDir, "chat.jsonl");
  const blockedStore = new ChatStore(blocked);
  fs.writeFileSync(blocked, raw);
  fs.writeFileSync(path.join(blockedDir, "archive"), "不能作为归档目录");
  assert.throws(() => blockedStore.compact());
  assert.throws(() => blockedStore.clear());
  assert.equal(fs.readFileSync(blocked, "utf8"), raw);
  console.log("PASS 归档失败时保留完整流水");

  fs.mkdirSync(path.join(root, "scripts"));
  const script = path.join(root, "scripts", "dreaming.mjs");
  fs.writeFileSync(script, `
    import fs from "node:fs";
    fs.mkdirSync("memory/dreaming", { recursive: true });
    const report = "memory/dreaming/this-run.json";
    fs.writeFileSync(report, JSON.stringify({ mode: "review-only", until: new Date().toISOString(), candidates: [{}] }));
    console.log(JSON.stringify({ report, candidates: 1 }));
  `);
  const prepared = await prepareDreamingPrompt(root, "周整理说明");
  assert.equal(prepared.candidates, 1);
  assert.match(prepared.prompt, /this-run\.json/);
  assert.ok(prepared.prompt.endsWith("周整理说明"));
  fs.writeFileSync(script, `console.log(JSON.stringify({ report: "memory/dreaming/this-run.json", candidates: 1 }));`);
  await assert.rejects(prepareDreamingPrompt(root, "周整理说明"), /本轮完整报告/);
  fs.writeFileSync(script, "process.exitCode = 1;");
  await assert.rejects(prepareDreamingPrompt(root, "周整理说明"));
  console.log("PASS 任务只接收本轮报告，脚本失败或重用旧报告时终止");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
