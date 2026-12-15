// 职责：`t4 dynamic-workflow` 审批摘要的纯输出：名称、阶段数、脚本副本与来源路径。
// 边界：只测 startResultLine；不连接服务器、不启动运行。
// 不变量：有 approval.sourcePath 时一定出现 `source <path>`，没有时一定不出现。
import { assert, it } from "@effect/vitest";
import type { DynamicWorkflowApproval, DynamicWorkflowStartResult } from "@n9tools/contracts";
import * as fc from "fast-check";

import { startResultLine } from "./dynamicWorkflow.ts";

const approval = (sourcePath: string | undefined): DynamicWorkflowApproval => ({
  name: "deep-research",
  description: "research",
  projectPath: "/repo",
  scriptDigest: "digest",
  phases: [{ title: "Plan" }, { title: "Report" }],
  canRemember: true,
  ...(sourcePath === undefined ? {} : { sourcePath }),
});

const result = (sourcePath: string | undefined): DynamicWorkflowStartResult => ({
  runId: "run-1",
  status: "awaiting_approval",
  scriptPath: "/state/dynamic-workflows/run-1/script.js",
  approval: approval(sourcePath),
});

it("∀ approval source paths: the CLI line names the exact source file", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 80 }), (sourcePath) => {
      const line = startResultLine(result(sourcePath));
      assert.include(line, `source ${sourcePath}`);
      // The copy under the managed folder stays visible next to the original source.
      assert.include(line, "/state/dynamic-workflows/run-1/script.js");
      assert.include(line, "approval: deep-research (2 phases)");
    }),
    { numRuns: 200 },
  );
});

it("omits the source marker when the approval has no source path", () => {
  const line = startResultLine(result(undefined));
  assert.notInclude(line, "source /");
  assert.notInclude(line, "source ");
  assert.include(line, "approval: deep-research (2 phases)");
});

it("prints a start without approval as just the run id, status and script copy", () => {
  const line = startResultLine({
    runId: "run-2",
    status: "running",
    scriptPath: "/state/dynamic-workflows/run-2/script.js",
  });
  assert.strictEqual(line, "run-2  running  /state/dynamic-workflows/run-2/script.js");
});
