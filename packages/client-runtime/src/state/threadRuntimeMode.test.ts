// 职责：验证批准并停止询问、运行中调低权限模式这两个流程的草稿处理与失败提示。
// 边界：命令、草稿与弹窗都用内存实现注入；模式高低与错误判断用真实实现，不使用模块替换。
// 不变量：命令失败时保留用户的选择；只有下一条消息也无法解决的失败才提示。
import {
  CommandId,
  OrchestrationV2DispatchCommandError,
  type RuntimeMode,
} from "@n9tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { approveAndStopAsking, pickRuntimeMode } from "./threadRuntimeMode.ts";

const succeeded = AsyncResult.success(undefined);
const refused = (fields: { readonly blockedByActiveTurn?: true } = {}) =>
  AsyncResult.fail(
    new OrchestrationV2DispatchCommandError({
      commandId: CommandId.make("command"),
      commandType: "thread.runtime-mode.set",
      message: "Refused",
      ...fields,
    }),
  );

function setup(initial?: RuntimeMode) {
  let picked = initial;
  const failures: Array<unknown> = [];
  return {
    picked: () => picked,
    failures,
    input: {
      pick: {
        current: () => picked,
        set: (mode: RuntimeMode) => {
          picked = mode;
        },
        release: (mode: RuntimeMode) => {
          if (picked === mode) picked = undefined;
        },
      },
      showFailure: (error: unknown) => {
        failures.push(error);
      },
      limitsRoomBots: async () => false,
    },
  };
}

it("drops an older mode pick once the thread stopped asking, but not one made meanwhile", async () => {
  const older = setup("auto");
  await approveAndStopAsking({ ...older.input, approve: async () => succeeded });
  expect(older.picked()).toBeUndefined();

  const newer = setup("auto");
  await approveAndStopAsking({
    ...newer.input,
    approve: async () => {
      newer.input.pick.set("approval-required");
      return succeeded;
    },
  });
  expect(newer.picked()).toBe("approval-required");
});

it("keeps the pick and says so when the server refuses to stop asking", async () => {
  const { input, picked, failures } = setup("auto");
  await approveAndStopAsking({ ...input, approve: async () => refused() });
  expect(picked()).toBe("auto");
  expect(failures).toMatchObject([{ message: "Refused" }]);
});

type Thread = NonNullable<Parameters<typeof pickRuntimeMode>[0]["thread"]>;
const runtime = (status: "running" | "idle") => ({ status }) as Thread["runtime"];
const running: Thread = {
  runtimeMode: "full-access",
  runtime: runtime("running"),
  pendingBackgroundTasks: [],
};
const subagentTask = { kind: "subagent" } as Thread["pendingBackgroundTasks"][number];
const idle: Thread = { ...running, runtime: runtime("idle") };
const capable = { stopAskingInThread: true };

it.each([
  ["a lower mode while a turn runs", { thread: running, capabilities: capable }, true],
  ["an idle thread", { thread: idle, capabilities: capable }, false],
  [
    "work left running after the turn",
    {
      thread: { ...idle, pendingBackgroundTasks: [subagentTask] },
      capabilities: capable,
    },
    true,
  ],
  [
    "a mode the thread is not above",
    { thread: { ...running, runtimeMode: "approval-required" as const }, capabilities: capable },
    false,
  ],
  ["an older server", { thread: running, capabilities: {} }, false],
])("decides whether to save at once for %s", async (_case, fields, savedAtOnce) => {
  const { input, picked } = setup();
  let saves = 0;
  await pickRuntimeMode({
    ...input,
    ...fields,
    mode: "auto",
    save: async () => {
      saves += 1;
      return succeeded;
    },
  });
  expect(saves).toBe(savedAtOnce ? 1 : 0);
  expect(picked()).toBe(savedAtOnce ? undefined : "auto");
});

it.each([
  ["quietly when only the running turn blocks it", refused({ blockedByActiveTurn: true }), []],
  ["with a message otherwise", refused(), [{ message: "Refused" }]],
])("keeps a lower mode that was not saved, %s", async (_case, result, shown) => {
  const { input, picked, failures } = setup();
  await pickRuntimeMode({
    ...input,
    thread: running,
    capabilities: capable,
    mode: "approval-required",
    save: async () => result,
  });
  expect(picked()).toBe("approval-required");
  expect(failures).toMatchObject(shown);
});

const host: Thread = { ...idle, runtimeMode: "auto" };

it("saves a lower mode at once on an idle thread that limits a room's bots, and no higher one", async () => {
  const { input, picked } = setup();
  const saved: Array<RuntimeMode> = [];
  let roomReads = 0;
  const pick = (mode: RuntimeMode) =>
    pickRuntimeMode({
      ...input,
      mode,
      thread: host,
      capabilities: {},
      limitsRoomBots: async () => {
        roomReads += 1;
        return true;
      },
      save: async () => {
        saved.push(mode);
        return succeeded;
      },
    });
  await pick("full-access");
  expect(saved).toEqual([]);
  expect(roomReads).toBe(0);
  expect(picked()).toBe("full-access");

  await pick("approval-required");
  expect(saved).toEqual(["approval-required"]);
  expect(picked()).toBeUndefined();
});

it("leaves a room's limit alone when the person picks again before the rooms are read", async () => {
  const { input, picked } = setup();
  let saves = 0;
  await pickRuntimeMode({
    ...input,
    mode: "approval-required",
    thread: host,
    capabilities: capable,
    limitsRoomBots: async () => {
      input.pick.set("full-access");
      return true;
    },
    save: async () => {
      saves += 1;
      return succeeded;
    },
  });
  expect(saves).toBe(0);
  expect(picked()).toBe("full-access");
});

it.each([
  ["in full access", running],
  ["in a mode the next message would save", { ...running, runtimeMode: "auto" as const }],
])("says so when a running turn %s keeps a room's limit from going down", async (_case, thread) => {
  const { input, picked, failures } = setup();
  let roomReads = 0;
  await pickRuntimeMode({
    ...input,
    mode: "approval-required",
    thread,
    capabilities: capable,
    limitsRoomBots: async () => {
      roomReads += 1;
      return true;
    },
    save: async () => refused({ blockedByActiveTurn: true }),
  });
  expect(picked()).toBe("approval-required");
  expect(failures).toMatchObject([{ message: "Refused" }]);
  expect(roomReads).toBe(1);
});
