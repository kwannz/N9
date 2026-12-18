// 职责：N9 Harness 的 todo_write 工具：模型借它维护多步任务清单，适配器把调用投影成 todo_list 计划。
// 边界：运行在 Pi 进程内，只注册工具；不读写文件、不访问网络，清单状态只存在于工具调用参数里。
// 不变量：参数是纯 JSON Schema（Pi 按任意 JSON Schema 校验）；执行无副作用，只回一句确认。

export const N9_TODO_WRITE_TOOL_NAME = "todo_write";

export const N9_TODO_WRITE_DESCRIPTION = `Create or update the task list for the current work. The user sees it above the composer.

Use it for work with 3 or more distinct steps, when the user gives several tasks, or when new steps come up mid-task. Skip it for a single trivial step or a purely conversational reply.

Each call replaces the whole list. Keep exactly one item in_progress while you work. Mark an item completed as soon as it is done, not in batches at the end, and add or remove items as the plan changes. Only mark an item completed when it is fully done; keep it in_progress if it is blocked or failing.`;

const TODO_STATUSES = ["pending", "in_progress", "completed"] as const;

export const N9_TODO_WRITE_PARAMETERS = {
  type: "object",
  properties: {
    todos: {
      type: "array",
      description: "The full, updated task list.",
      items: {
        type: "object",
        properties: {
          content: { type: "string", minLength: 1, description: "What the step does." },
          status: { type: "string", enum: TODO_STATUSES },
        },
        required: ["content", "status"],
        additionalProperties: false,
      },
    },
  },
  required: ["todos"],
  additionalProperties: false,
} as const;

interface TodoToolResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly details: Record<string, unknown>;
}

export interface TodoExtensionApi {
  registerTool(tool: {
    readonly name: string;
    readonly label: string;
    readonly description: string;
    readonly promptSnippet?: string;
    readonly parameters: unknown;
    execute(toolCallId: string, params: Record<string, unknown>): Promise<TodoToolResult>;
  }): void;
}

/** A short acknowledgement; the list itself is already in the call the model just made. */
export function todoWriteAck(params: Record<string, unknown>): string {
  const todos = Array.isArray(params["todos"]) ? (params["todos"] as ReadonlyArray<unknown>) : [];
  const completed = todos.filter(
    (todo) =>
      typeof todo === "object" && todo !== null && Reflect.get(todo, "status") === "completed",
  ).length;
  return `Todo list updated: ${completed}/${todos.length} completed.`;
}

export default async function n9TodoExtension(pi: TodoExtensionApi): Promise<void> {
  pi.registerTool({
    name: N9_TODO_WRITE_TOOL_NAME,
    label: "Todo",
    description: N9_TODO_WRITE_DESCRIPTION,
    promptSnippet: "todo_write: track multi-step work as a task list the user can see",
    parameters: N9_TODO_WRITE_PARAMETERS,
    async execute(_toolCallId, params) {
      return { content: [{ type: "text", text: todoWriteAck(params) }], details: {} };
    },
  });
}
