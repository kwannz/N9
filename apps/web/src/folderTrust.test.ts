// 职责：固化询问规约：只有从未回答过、且所选 Agent 会加载其中内容的文件夹才问，且只问一次。
// 边界：服务端以参数传入；真正不加载由服务端用例与断网容器验证。
// 不变量：任何读不到、没权限、没人看的情况都放行发送，绝不替用户写下回答。
import { EnvironmentId, type FolderTrust } from "@n9tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ensureFolderTrustAnswered,
  readFolderTrustState,
  respondToFolderTrust,
  subscribeFolderTrustHost,
} from "./folderTrust";

const state = {
  canAnswer: true,
  folders: new Map<string, FolderTrust>(),
  reads: 0,
  answers: [] as Array<{ readonly cwd: string; readonly trusted: boolean }>,
  refusal: undefined as string | undefined,
};

let folderCount = 0;
/** A path no earlier test asked about: the page remembers the ones it did. */
const folderWith = (trust: Pick<FolderTrust, "state" | "files"> | undefined) => {
  const cwd = `/repos/${++folderCount}`;
  if (trust !== undefined) state.folders.set(cwd, { folder: cwd, ...trust });
  return cwd;
};
const files = [{ path: ".mcp.json", drivers: ["claudeAgent"] }];
const ensure = (cwds: ReadonlyArray<string>, driver = "claudeAgent") =>
  ensureFolderTrustAnswered(
    { environmentId: EnvironmentId.make("environment:trust"), cwds, drivers: [driver] },
    {
      canAnswer: state.canAnswer,
      read: async (cwd) => {
        state.reads++;
        return state.folders.get(cwd);
      },
      save: async (cwd, trusted) => {
        if (state.refusal === undefined) state.answers.push({ cwd, trusted });
        return state.refusal;
      },
    },
  );
const answer = async (value: Parameters<typeof respondToFolderTrust>[1]) => {
  await vi.waitFor(() => expect(readFolderTrustState().open).toBe(true));
  respondToFolderTrust(readFolderTrustState().request!.id, value);
};

describe("asking whether to trust a folder", () => {
  beforeEach(() => {
    state.canAnswer = true;
    state.refusal = undefined;
    state.reads = 0;
    state.answers = [];
  });

  it("asks once for every undecided folder and records the one answer for each", async () => {
    const unmount = subscribeFolderTrustHost(() => {});
    const cwds = [
      folderWith({ state: "undecided", files }),
      folderWith({ state: "trusted", files }),
      folderWith({ state: "undecided", files }),
    ];
    const outcome = ensure(cwds);
    await answer("decline");
    expect(await outcome).toEqual({ status: "proceed" });
    expect(readFolderTrustState().request?.folders.map(({ folder }) => folder)).toEqual([
      cwds[0],
      cwds[2],
    ]);
    expect(state.answers).toEqual([
      { cwd: cwds[0], trusted: false },
      { cwd: cwds[2], trusted: false },
    ]);
    state.reads = 0;
    expect(await ensure(cwds)).toEqual({ status: "proceed" });
    expect(state.reads).toBe(0);
    unmount();
  });

  it("sends nothing and records nothing when the question is closed", async () => {
    const unmount = subscribeFolderTrustHost(() => {});
    const cwd = folderWith({ state: "undecided", files });
    const outcome = ensure([cwd]);
    await answer("dismissed");
    expect(await outcome).toEqual({ status: "cancelled" });
    expect(state.answers).toEqual([]);
    const again = ensure([cwd]);
    await answer("trust");
    expect(await again).toEqual({ status: "proceed" });
    expect(state.answers).toEqual([{ cwd, trusted: true }]);
    unmount();
  });

  it("asks on a later send once an unasked folder starts to bring settings", async () => {
    const unmount = subscribeFolderTrustHost(() => {});
    for (const before of [
      { state: "in-use" as const, files },
      { state: "undecided" as const, files: [] },
    ]) {
      const cwd = folderWith(before);
      expect(await ensure([cwd])).toEqual({ status: "proceed" });
      expect(readFolderTrustState().open).toBe(false);
      state.folders.set(cwd, { folder: cwd, state: "undecided", files });
      const outcome = ensure([cwd]);
      await answer("trust");
      expect(await outcome).toEqual({ status: "proceed" });
      expect(state.answers.at(-1)).toEqual({ cwd, trusted: true });
    }
    unmount();
  });

  it("holds the message back when the answer could not be saved, and asks again", async () => {
    const unmount = subscribeFolderTrustHost(() => {});
    const cwd = folderWith({ state: "undecided", files });
    state.refusal = "Git settings are read-only";
    const outcome = ensure([cwd]);
    await answer("trust");
    expect(await outcome).toEqual({ status: "blocked", message: state.refusal });
    state.refusal = undefined;
    const again = ensure([cwd]);
    await answer("trust");
    expect(await again).toEqual({ status: "proceed" });
    unmount();
  });

  it("lets the send go on unasked when there is nothing to ask or nobody who may answer", async () => {
    const unmount = subscribeFolderTrustHost(() => {});
    for (const trust of [
      undefined,
      { state: "trusted" as const, files },
      { state: "in-use" as const, files },
      { state: "declined" as const, files },
      { state: "undecided" as const, files: [] },
    ])
      expect(await ensure([folderWith(trust)])).toEqual({ status: "proceed" });
    const other = folderWith({ state: "undecided", files });
    expect(await ensure([other], "codex")).toEqual({ status: "proceed" });
    state.canAnswer = false;
    expect(await ensure([other])).toEqual({ status: "proceed" });
    unmount();
    state.canAnswer = true;
    expect(await ensure([other])).toEqual({ status: "proceed" });
    expect(state.answers).toEqual([]);
  });
});
