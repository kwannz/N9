// 职责：把 TodoWrite 形态的待办输入（Claude TodoWrite、N9 Harness todo_write）映射成 todo_list 计划步骤与状态。
// 边界与依赖：纯函数，只依赖 contracts 类型；事件投影留在各适配器。
// 核心不变量：步骤 id 由输入下标决定（同一下标始终同一 id）；计划为 completed 当且仅当全部步骤 completed。

import type { OrchestrationV2PlanArtifact, OrchestrationV2PlanStep } from "@n9tools/contracts";

function todosOf(input: unknown): unknown {
  const value =
    typeof input === "object" && input !== null && Reflect.get(input, "type") === "record"
      ? Reflect.get(input, "value")
      : input;
  return typeof value === "object" && value !== null ? Reflect.get(value, "todos") : undefined;
}

/** Whether the input carries a todos array at all; malformed calls must not clear a shown list. */
export function hasTodoList(input: unknown): boolean {
  return Array.isArray(todosOf(input));
}

/** Steps from `{ todos: [{ content, status }] }`, also wrapped as `{ type: "record", value }`. */
export function todoListSteps(input: unknown): ReadonlyArray<OrchestrationV2PlanStep> {
  const todos = todosOf(input);
  if (!Array.isArray(todos)) return [];
  return todos.flatMap((todo, index) => {
    if (typeof todo !== "object" || todo === null) return [];
    const content = Reflect.get(todo, "content");
    const text = typeof content === "string" ? content.trim() : "";
    if (text.length === 0) return [];
    const nativeStatus = Reflect.get(todo, "status");
    return [
      {
        id: `todo-${index}`,
        text,
        status:
          nativeStatus === "completed"
            ? "completed"
            : nativeStatus === "in_progress"
              ? "running"
              : "pending",
      },
    ];
  });
}

export function todoListPlanStatus(
  steps: ReadonlyArray<OrchestrationV2PlanStep>,
): Extract<OrchestrationV2PlanArtifact["status"], "completed" | "active"> {
  return steps.every((step) => step.status === "completed") ? "completed" : "active";
}
