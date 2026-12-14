// 职责：验证审批选项作用域映射与静态说明。
// 边界：只调用纯函数与决策 fixture。
// 不变量：单次/会话/工作区作用域按固定顺序展示；未提供请求类型时不伪造范围。
import { describe, expect, it } from "vite-plus/test";

import { approvalScopeCaption, approvalScopes } from "./ComposerPendingApprovalActions.logic";

describe("approval scope caption", () => {
  it("maps decisions to once, session and workspace scopes in stable order", () => {
    expect(
      approvalScopes([
        { decision: "acceptAlways" },
        { decision: "accept" },
        { decision: "acceptForSession" },
        { decision: "decline" },
      ]),
    ).toEqual({ once: true, session: true, workspace: true });
    expect(
      approvalScopeCaption(
        [{ decision: "acceptForSession" }, { decision: "accept" }],
        undefined,
        "command",
      ),
    ).toBe("Scope: Command · Once · Session");
  });

  it("returns null when no decision grants a scope", () => {
    expect(approvalScopeCaption([{ decision: "decline" }, { decision: "cancel" }])).toBeNull();
  });
});
