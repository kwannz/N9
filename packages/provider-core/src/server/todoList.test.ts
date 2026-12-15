// 职责：用属性测试固化 todo 输入到 todo_list 步骤与计划状态的映射。
// 边界与依赖：纯函数测试，不触达适配器或 I/O。
// 核心不变量：id 由下标决定；in_progress→running、completed→completed、其余→pending；全 completed ⇔ 计划 completed。

import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2PlanStep } from "@t4tools/contracts";
import * as fc from "fast-check";

import { hasTodoList, todoListPlanStatus, todoListSteps } from "./todoList.ts";

const todoArbitrary = fc.record({
  content: fc.oneof(
    fc.string(),
    fc.constant("  "),
    fc.string({ minLength: 1 }).map((s) => `x${s}`),
  ),
  status: fc.oneof(
    fc.constantFrom("pending", "in_progress", "completed"),
    fc.string(),
    fc.constant(undefined),
  ),
});

describe("todoListSteps", () => {
  it("∀ todos: ids follow the input index, status maps, blank content is dropped", () => {
    fc.assert(
      fc.property(fc.array(todoArbitrary, { maxLength: 12 }), fc.boolean(), (todos, wrapped) => {
        const steps = todoListSteps(wrapped ? { type: "record", value: { todos } } : { todos });
        const expected: ReadonlyArray<OrchestrationV2PlanStep> = todos.flatMap((todo, index) =>
          todo.content.trim().length === 0
            ? []
            : [
                {
                  id: `todo-${index}`,
                  text: todo.content.trim(),
                  status:
                    todo.status === "in_progress"
                      ? "running"
                      : todo.status === "completed"
                        ? "completed"
                        : "pending",
                },
              ],
        );
        assert.deepStrictEqual(steps, expected);
        // Stable ids: re-running on the same input (an update of the same call) yields the same ids.
        assert.deepStrictEqual(
          todoListSteps({ todos }).map((step) => step.id),
          steps.map((step) => step.id),
        );
        assert.strictEqual(
          todoListPlanStatus(steps),
          steps.every((step) => step.status === "completed") ? "completed" : "active",
        );
      }),
    );
  });

  it("∀ non-todo input: yields no steps", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.anything(), fc.record({ todos: fc.oneof(fc.string(), fc.integer()) })),
        (input) => {
          const todos =
            typeof input === "object" && input !== null ? Reflect.get(input, "todos") : undefined;
          fc.pre(!Array.isArray(todos) && Reflect.get(Object(input), "type") !== "record");
          assert.deepStrictEqual(todoListSteps(input), []);
        },
      ),
    );
  });

  it("∀ input: hasTodoList is false only when there is no list, which yields no steps", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.anything(),
          fc.record({ todos: fc.oneof(fc.string(), fc.integer(), fc.constant(null)) }),
          fc.array(todoArbitrary, { maxLength: 4 }).map((todos) => ({ todos })),
          fc.array(todoArbitrary, { maxLength: 4 }).map((todos) => ({
            type: "record",
            value: { todos },
          })),
        ),
        (input) => {
          if (!hasTodoList(input)) assert.deepStrictEqual(todoListSteps(input), []);
          if (todoListSteps(input).length > 0) assert.isTrue(hasTodoList(input));
        },
      ),
    );
    // An explicitly emptied list is still a list (it clears the plan), unlike missing todos.
    assert.isTrue(hasTodoList({ todos: [] }));
    assert.isFalse(hasTodoList({}));
  });

  it("∀ steps: the plan completes iff every step completed", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("pending", "in_progress", "completed"), { maxLength: 8 }),
        (statuses) => {
          const steps = todoListSteps({
            todos: statuses.map((status, index) => ({ content: `step ${index}`, status })),
          });
          assert.strictEqual(
            todoListPlanStatus(steps) === "completed",
            statuses.every((status) => status === "completed"),
          );
        },
      ),
    );
  });
});
