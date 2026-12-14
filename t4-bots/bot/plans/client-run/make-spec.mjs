#!/usr/bin/env node
// Usage: node make-spec.mjs <PHASE e.g. P2> <PREV_JSON path relative to repo> <isolation: pre|post>
// Writes /Users/leon/.orca/bots/bot/plans/client-run/spec-<PHASE>.md
import fs from "node:fs";
import path from "node:path";

const [phase, prevJson, iso] = process.argv.slice(2);
if (!phase || !prevJson || !iso) {
  console.error("usage: make-spec.mjs <PHASE> <PREV_JSON> <pre|post>");
  process.exit(2);
}
const here = path.dirname(new URL(import.meta.url).pathname);
const repo = "/Volumes/ROG ESD-S1C Media/client";
const plan = fs.readFileSync("/Users/leon/.orca/bots/bot/plans/client-plan.md", "utf8");
const spec = fs.readFileSync(path.join(repo, "docs/executor-spec.md"), "utf8");
const header = fs.readFileSync(path.join(here, "common-header.md"), "utf8");

const x0 = spec.slice(spec.indexOf("## X0"), spec.indexOf("## 怎么发")).trim();
const common = plan.slice(plan.indexOf("### 所有阶段共用"), plan.indexOf("### P0 ")).trim();
const start = plan.indexOf(`### ${phase} `);
if (start < 0) {
  console.error(`phase ${phase} not found in plan`);
  process.exit(1);
}
const rest = plan.slice(start + 4);
const nextPhase = rest.search(/\n### P\d+ /);
const openIssues = rest.indexOf("\n## Open Issues");
const end = [nextPhase, openIssues].filter((i) => i >= 0).sort((a, b) => a - b)[0];
const block = plan.slice(start, start + 4 + end).trim();

const isolation =
  iso === "pre"
    ? "钥匙串测试后端还没有自动接线（P4 才做）。`pnpm test`、`cargo test` 与 `node bench/run.mjs` 一律在 `sandbox-exec -f \"bench/results/card0-2026-12-01T04-43-48Z/automation.sb\" <命令>` 下运行（规划方的 P0 就是这样跑的）。该配置下 J 组与 C8 测不了，这是已知限制，不算本阶段回退。"
    : "P4 已把钥匙串测试后端接线进 `pnpm test`；按计划 STD 第 2 步用 S1 验证。基准仍在 `sandbox-exec -f \"bench/results/card0-2026-12-01T04-43-48Z/automation.sb\" node bench/run.mjs ...` 下运行，以保持可比性；需要真实 ego-browser 的 J 组按阶段说明处理。";

const out = header
  .replaceAll("{{PHASE}}", phase)
  .replaceAll("{{PREV_JSON}}", prevJson)
  .replace("{{ISOLATION}}", isolation)
  .replace("{{X0}}", x0)
  .replace("{{COMMON}}", common)
  .replace("{{PHASE_BLOCK}}", block);
const file = path.join(here, `spec-${phase}.md`);
fs.writeFileSync(file, out);
console.log(`${file} (${out.length} chars)`);
