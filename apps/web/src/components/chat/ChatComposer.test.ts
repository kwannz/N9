// 职责：验证 composer 在启动显式流程命令前对活动 process run 的判断。
// 边界：只测纯判定函数，不挂载组件、不发 RPC。
// 不变量：只要同一线程存在未结束的 process-* run，就拒绝再启动第二个流程。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { hasActiveProcessRun } from "./ChatComposer";

describe("hasActiveProcessRun", () => {
  it("treats an unknown or empty list as free", () => {
    expect(hasActiveProcessRun(undefined)).toBe(false);
    expect(hasActiveProcessRun([])).toBe(false);
  });

  it("blocks only a live process-* run", () => {
    expect(hasActiveProcessRun([{ workflow: "process-bug-fix", endedAt: null }])).toBe(true);
    expect(
      hasActiveProcessRun([
        { workflow: "process-bug-fix", endedAt: "2026-01-01T00:00:00.000Z" },
        { workflow: "review", endedAt: null },
      ]),
    ).toBe(false);
  });

  it("blocks exactly when some process run has not ended", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            workflow: fc.constantFrom("process-bug-fix", "process-feature", "review", "deploy"),
            endedAt: fc.option(fc.constant("2026-01-01T00:00:00.000Z"), { nil: null }),
          }),
        ),
        (runs) => {
          const expected = runs.some(
            (run) => run.workflow.startsWith("process-") && run.endedAt === null,
          );
          expect(hasActiveProcessRun(runs)).toBe(expected);
        },
      ),
    );
  });
});
