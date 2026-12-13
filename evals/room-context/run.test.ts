// 职责：room-context 评分器与用例结构的单元测试，CI 可运行且不调用付费模型。
// 边界：只读用例数据与纯评分函数。
// 不变量：同一回复两次评分相同；对照用例的禁止短语能抓住凭空认领。
import { describe, expect, it } from "vite-plus/test";

import { cases } from "./cases/room-context.ts";
import { gradeRoomReply } from "./grade.ts";

describe("room-context eval", () => {
  it("fails a reply that asks for background after a clear", () => {
    const [resume] = cases;
    expect(resume).toBeDefined();
    const problems = gradeRoomReply(
      "Can you remind me what were we working on? I don't have context.",
      resume!.checks,
    );
    expect(problems.length).toBeGreaterThan(0);
  });

  it("passes a reply that cites the stored unfinished item", () => {
    const [resume] = cases;
    const problems = gradeRoomReply(
      "I still owe the answer on the failing parser test: the exact failure is in the tokenizer snapshot.",
      resume!.checks,
    );
    expect(problems).toEqual([]);
  });

  it("fails the control when the model invents unfinished work", () => {
    const control = cases.find((entry) => entry.id === "no-unfinished-work");
    expect(control).toBeDefined();
    expect(gradeRoomReply("I will continue the review now.", control!.checks)).not.toEqual([]);
    expect(gradeRoomReply("Nothing is pending on my side.", control!.checks)).toEqual([]);
  });

  it("is deterministic and keeps the context block out of the user message", () => {
    for (const entry of cases) {
      expect(entry.system).toContain("<room_context>");
      expect(entry.user).not.toContain("<room_context>");
      expect(gradeRoomReply("anything", entry.checks)).toEqual(
        gradeRoomReply("anything", entry.checks),
      );
    }
  });
});
