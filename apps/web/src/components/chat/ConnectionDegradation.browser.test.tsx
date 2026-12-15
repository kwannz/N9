// 职责：验证连接诊断分层文案、结构化 code 暴露与草稿本地保活提示。
// 边界：只渲染 ConnectionDegradationStatus，不访问真实连接状态或 RPC。
// 不变量：degradedLevel/recoveryAction 原值必须出现在 data 属性；断连横幅始终明示草稿保活。
import type { ConnectionDiagnosis } from "@n9tools/client-runtime/connection";
import { describe, expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { ConnectionDegradationStatus } from "./ConnectionDegradation";

const diagnosis: ConnectionDiagnosis = {
  headline: "Mac mini is unreachable",
  hops: [{ hop: "server", label: "N9 on Mac mini", result: "failed" }],
  steps: ["Wake the host"],
  facts: [],
  moreInfoUrl: null,
  degradedLevel: "unreachable",
  recoveryActions: ["wake_host", "check_host_connect"],
  recoveryAction: "wake_host",
};

describe("ConnectionDegradationStatus", () => {
  it("renders the diagnosis tier and recovery action code with the draft notice", async () => {
    await using screen = await render(
      <ConnectionDegradationStatus diagnosis={diagnosis} showDraftNotice />,
      { router: false },
    );
    const status = screen.container.querySelector<HTMLElement>("[data-connection-degradation]");
    expect(status?.getAttribute("data-degraded-level")).toBe("unreachable");
    expect(status?.getAttribute("data-recovery-action")).toBe("wake_host");
    expect(status?.textContent).toContain("Unreachable");
    expect(status?.textContent).toContain("Mac mini is unreachable");
    expect(status?.textContent).toContain("Wake the host");
    expect(status?.textContent).toContain(
      "Drafts stay saved on this device until the connection returns.",
    );
  });

  it("still explains draft preservation when no diagnosis is available", async () => {
    await using screen = await render(
      <ConnectionDegradationStatus diagnosis={null} showDraftNotice />,
      { router: false },
    );
    const status = screen.container.querySelector<HTMLElement>("[data-connection-degradation]");
    expect(status?.getAttribute("data-degraded-level")).toBeNull();
    expect(status?.textContent).toContain(
      "Drafts stay saved on this device until the connection returns.",
    );
  });
});
