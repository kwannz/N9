// 职责：守住工具并发契约：写批次全局串行、只读批次不等待，message_end 是批次屏障。
// 边界：纯调度逻辑测试，不绑定 Pi 事件；绑定层只把 message_end/tool_result 接到这些句柄。
// 不变量：任意时刻至多一个写批次在途；写批次按到达顺序启动；只读批次从不排队。

import { describe, expect, it } from "vite-plus/test";

import { WriteBatchScheduler, toolConcurrencyClass } from "./execution.ts";

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** 固定种子的 xorshift32，给属性测试提供可复现的任意输入。 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

describe("toolConcurrencyClass", () => {
  it("treats only the built-in search and read tools as concurrency safe", () => {
    for (const name of ["read", "grep", "find", "ls"]) {
      expect(toolConcurrencyClass(name)).toBe("read-only");
    }
    for (const name of ["edit", "write", "bash", "powershell", "unknown_tool"]) {
      expect(toolConcurrencyClass(name)).toBe("serial");
    }
  });
});

describe("WriteBatchScheduler", () => {
  it("runs one write batch at a time even when callers start together", async () => {
    const scheduler = new WriteBatchScheduler();
    const random = seededRandom(9);
    for (let run = 0; run < 40; run++) {
      const starts: Array<number> = [];
      const durations = Array.from({ length: 5 }, () => Math.floor(random() * 3));
      const tasks = durations.map(async (dips, index) => {
        const batch = await scheduler.beginBatch(["edit", "read"]);
        starts.push(index);
        await Promise.all(Array.from({ length: dips }, () => Promise.resolve()));
        batch.complete();
      });
      await Promise.all(tasks);
      expect(starts.toSorted()).toEqual([0, 1, 2, 3, 4]);
    }
  });

  it("does not make a read-only batch wait for an active write batch", async () => {
    const scheduler = new WriteBatchScheduler();
    const held = await scheduler.beginBatch(["edit"]);
    const read = await scheduler.beginBatch(["read", "grep"]);
    expect(scheduler.activeWriteBatches).toBe(1);
    read.complete();
    expect(scheduler.activeWriteBatches).toBe(1);
    held.complete();
    expect(scheduler.activeWriteBatches).toBe(0);
  });

  it("starts waiting write batches in arrival order", async () => {
    const scheduler = new WriteBatchScheduler();
    const first = await scheduler.beginBatch(["edit"]);
    const events: Array<string> = [];
    const secondStart = deferred();
    const second = (async () => {
      const batch = await scheduler.beginBatch(["write"]);
      events.push("second");
      secondStart.resolve();
      return batch;
    })();
    const thirdStart = deferred();
    const third = (async () => {
      const batch = await scheduler.beginBatch(["bash"]);
      events.push("third");
      thirdStart.resolve();
      return batch;
    })();

    await Promise.resolve();
    expect(events).toEqual([]);
    first.complete();
    const secondBatch = await second;
    await secondStart.promise;
    expect(events).toEqual(["second"]);
    secondBatch.complete();
    const thirdBatch = await third;
    await thirdStart.promise;
    expect(events).toEqual(["second", "third"]);
    thirdBatch.complete();
  });

  it("releases a write batch only once even when completion is repeated", async () => {
    const scheduler = new WriteBatchScheduler();
    const batch = await scheduler.beginBatch(["edit"]);
    batch.complete();
    batch.complete();
    expect(scheduler.activeWriteBatches).toBe(0);
    const next = await scheduler.beginBatch(["write"]);
    expect(scheduler.activeWriteBatches).toBe(1);
    next.complete();
  });

  it("never reports more than one active write batch across random interleavings", async () => {
    const random = seededRandom(31);
    for (let run = 0; run < 30; run++) {
      const scheduler = new WriteBatchScheduler();
      let active = 0;
      let maxActive = 0;
      const tasks = Array.from({ length: 6 }, async (_, index) => {
        const tools = random() < 0.4 ? ["read", "grep"] : ["edit", "read"];
        const batch = await scheduler.beginBatch(tools);
        if (tools.includes("edit")) {
          active += 1;
          maxActive = Math.max(maxActive, active);
        }
        await Promise.all(
          Array.from({ length: Math.floor(random() * 4) }, () => Promise.resolve()),
        );
        if (tools.includes("edit")) active -= 1;
        batch.complete();
        return index;
      });
      const finished = await Promise.all(tasks);
      expect(finished).toHaveLength(6);
      expect(maxActive).toBeLessThanOrEqual(1);
      expect(scheduler.activeWriteBatches).toBe(0);
    }
  });
});
