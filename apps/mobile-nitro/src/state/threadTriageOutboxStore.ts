/**
 * 职责：把环境离线期间的完成/稍后处理存盘，重启后仍能在重连时补发；对应 apps/mobile 的同名存储。
 * 边界：由 connection/storage.ts 注入 ThreadTriageOutboxStore；不依赖连接运行时，避免循环导入。
 * 不变量：本进程是唯一写入方，内存副本只在写盘成功后更新；读改写串行，移除环境时清掉其条目。
 */
import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
} from "@n9tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { readDurableFile, writeDurableFile } from "../platform/durableFiles.ts";

const OUTBOX_FILE = "thread-triage-outbox.json";

let stored: string | null | undefined;
// An interrupted update's promise keeps running, so updates queue here rather than on the fiber.
let settled: Promise<void> = Promise.resolve();

export const nitroThreadTriageOutboxStore = makeThreadTriageOutboxStore((next) =>
  Effect.tryPromise({
    try: () => {
      const update = settled.then(async () => {
        if (stored === undefined) stored = (await readDurableFile(OUTBOX_FILE)) ?? null;
        const value = next(stored);
        if (value === null) return;
        await writeDurableFile(OUTBOX_FILE, value);
        stored = value;
      });
      settled = update.catch(() => undefined);
      return update;
    },
    catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
  }),
);

clearWhenEnvironmentRemoved((environmentId) =>
  Effect.runPromise(nitroThreadTriageOutboxStore.clearEnvironment(environmentId)),
);
