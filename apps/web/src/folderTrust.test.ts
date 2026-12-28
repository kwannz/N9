// 职责：固化询问规约：只有从未回答过、且所选 Agent 会加载其中内容的文件夹才问，且只问一次。
// 边界：服务端以参数传入；真正不加载由服务端用例与断网容器验证。
// 不变量：任何读不到、没权限、没人看的情况都放行发送，绝不替用户写下回答。
import { EnvironmentId, type FolderTrust } from "@n9tools/contracts";
import * as fc from "fast-check";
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
  /** Folders the server never replies about, and ones whose read throws. */
  silent: new Set<string>(),
  broken: new Set<string>(),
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
        if (state.silent.has(cwd)) return new Promise<never>(() => {});
        if (state.broken.has(cwd)) throw new Error("The connection broke");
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

  it("never waits more than three seconds for the server, and asks it again on the next send", async () => {
    const unmount = subscribeFolderTrustHost(() => {});
    vi.useFakeTimers();
    try {
      const reply = fc.constantFrom("trusted", "unreadable", "silent");
      await fc.assert(
        fc.asyncProperty(fc.array(reply, { minLength: 1, maxLength: 4 }), async (replies) => {
          const cwds = replies.map((kind) =>
            folderWith(kind === "trusted" ? { state: "trusted", files } : undefined),
          );
          const silent = cwds.filter((_, index) => replies[index] === "silent");
          for (const cwd of silent) state.silent.add(cwd);
          let outcome: unknown;
          const sent = ensure(cwds).then((value) => (outcome = value));
          await vi.advanceTimersByTimeAsync(2_999);
          expect(outcome).toEqual(silent.length === 0 ? { status: "proceed" } : undefined);
          await vi.advanceTimersByTimeAsync(1);
          expect(outcome).toEqual({ status: "proceed" });
          await sent;
          expect(vi.getTimerCount()).toBe(0);

          // The server replies now. Only a folder it had answered for is taken as settled.
          for (const cwd of silent) {
            state.silent.delete(cwd);
            state.folders.set(cwd, { folder: cwd, state: "undecided", files });
          }
          state.reads = 0;
          const next = ensure(cwds);
          if (silent.length > 0) await answer("trust");
          expect(await next).toEqual({ status: "proceed" });
          expect(state.reads).toBe(replies.filter((kind) => kind !== "trusted").length);
          expect(state.answers.splice(0).map(({ cwd }) => cwd)).toEqual(silent);
          expect(vi.getTimerCount()).toBe(0);
        }),
        { numRuns: 60, examples: [[["silent"]], [["trusted", "silent"]], [["trusted"]]] },
      );

      const broken = folderWith(undefined);
      state.broken.add(broken);
      await expect(ensure([broken])).rejects.toThrow("The connection broke");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      unmount();
    }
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
