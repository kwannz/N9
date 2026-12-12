// 职责：为注入扩展声明 Pi 运行时包的最小类型面（包本身只存在于用户 Pi 安装中）。
// 边界：仅类型声明，运行期由用户 Pi 解析同名导入；不得在此实现运行时逻辑。
// 不变量：只声明扩展实际使用的成员；`--extension` 加载的真实 Pi API 负责语义。

declare module "@earendil-works/pi-coding-agent" {
  export type ExtensionUiLevel = "info" | "warning" | "error";

  export interface ExtensionModel {
    readonly provider: string;
    readonly id: string;
    readonly api?: string;
    readonly contextWindow?: number;
    readonly serviceTiers?: ReadonlyArray<{ readonly id: string }>;
  }

  export interface ExtensionUi {
    notify(message: string, level: ExtensionUiLevel): void;
    setStatus(key: string, text: string | undefined): void;
    confirm(
      title: string,
      detail: string,
      options: { readonly signal: AbortSignal },
    ): Promise<boolean>;
  }

  export interface ExtensionContext {
    readonly cwd: string;
    readonly signal: AbortSignal;
    readonly model?: ExtensionModel;
    readonly ui: ExtensionUi;
    readonly sessionManager: { getSessionFile(): string | undefined };
    isProjectTrusted(): boolean;
  }

  export interface ExtensionMessagePart {
    readonly type: string;
    readonly name: string;
    readonly [key: string]: unknown;
  }

  export interface ExtensionMessage {
    readonly role: string;
    readonly content: ReadonlyArray<ExtensionMessagePart>;
    readonly [key: string]: unknown;
  }

  export interface ExtensionToolResult {
    content: ReadonlyArray<{
      readonly type: string;
      readonly text?: string;
      readonly data?: string;
      readonly mimeType?: string;
    }>;
    structuredContent?: unknown;
    details?: unknown;
    isError?: boolean;
  }

  export interface ExtensionTool {
    readonly name: string;
    readonly label: string;
    readonly description: string;
    readonly parameters: unknown;
    readonly outputSchema?: unknown;
    readonly exposure?: "direct" | "deferred" | "model-only";
    readonly prepareLoadout?: () => { readonly hiddenDeclarations?: ReadonlyArray<string> };
    execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<ExtensionToolResult>;
  }

  export interface ExtensionSettingsSnapshot {
    readonly compaction?: {
      readonly enabled?: boolean;
      readonly reserveTokens?: number;
      readonly modelOverrides?: Readonly<
        Record<string, { readonly reserveTokens?: number } | undefined>
      >;
    };
  }

  export interface ExtensionCommand {
    readonly name: string;
    readonly source?: string;
    readonly sourceInfo: { readonly path: string };
  }

  export interface ExtensionToolSummary {
    readonly name: string;
    readonly sourceInfo: { readonly source?: string; readonly path?: string };
  }

  export interface ExtensionApi {
    on(
      event: "before_agent_start",
      handler: (
        event: {
          systemPrompt: string;
          systemPromptOptions?: {
            sections?: Record<string, string> | null;
            forceSystemPrompt?: string;
          };
        },
        ctx: ExtensionContext,
      ) => { systemPrompt: string } | undefined,
    ): void;
    on(
      event: "input",
      handler: (
        event: { text: string; images?: ReadonlyArray<unknown> },
        ctx: ExtensionContext,
      ) => Promise<
        | { action: "transform"; text: string; images: ReadonlyArray<unknown> | undefined }
        | undefined
      >,
    ): void;
    on(event: "agent_start", handler: (event: unknown, ctx: ExtensionContext) => void): void;
    on(
      event: "model_select",
      handler: (event: { model?: ExtensionModel }, ctx: ExtensionContext) => void,
    ): void;
    on(
      event: "session_shutdown",
      handler: (event: { reason?: string }, ctx: ExtensionContext) => void,
    ): void;
    on(event: "session_compact", handler: () => void): void;
    on(
      event: "session_before_compact",
      handler: (
        event: {
          customInstructions?: unknown;
          branchEntries: ReadonlyArray<{
            id: string;
            type?: string;
            [key: string]: unknown;
          }>;
          preparation: {
            tokensBefore: number;
            settings?: { reserveTokens?: number };
          };
        },
        ctx: ExtensionContext,
      ) => { compaction: Record<string, unknown> } | undefined,
    ): void;
    on(
      event: "context",
      handler: (event: {
        messages: ReadonlyArray<{ readonly content?: unknown; readonly [key: string]: unknown }>;
      }) =>
        | {
            messages: ReadonlyArray<{
              readonly content?: unknown;
              readonly [key: string]: unknown;
            }>;
          }
        | undefined,
    ): void;
    on(
      event: "before_provider_request",
      handler: (
        event: { payload: unknown },
        ctx: ExtensionContext,
      ) => Record<string, unknown> | undefined,
    ): void;
    on(
      event: "tool_call",
      handler: (
        event: { toolName: string; input: unknown },
        ctx: ExtensionContext,
      ) => Promise<{ block: true; reason: string } | undefined>,
    ): void;
    on(
      event: "message_end",
      handler: (event: { message: ExtensionMessage }) => { message: ExtensionMessage } | undefined,
    ): void;
    on(event: "session_tree", handler: (event: unknown, ctx: ExtensionContext) => void): void;
    on(
      event: "session_start",
      handler: (event: unknown, ctx: ExtensionContext) => Promise<void>,
    ): void;
    registerCommand(
      name: string,
      options: {
        readonly description: string;
        readonly handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
      },
    ): void;
    registerTool(tool: ExtensionTool): void;
    registerMcpServer?(name: string, config: Record<string, unknown>): void;
    unregisterMcpServer?(name: string): void;
    getCommands(): ReadonlyArray<ExtensionCommand>;
    getSettings?(): ExtensionSettingsSnapshot;
    getAllTools(): ReadonlyArray<ExtensionToolSummary>;
    getActiveTools(): ReadonlyArray<string>;
    setActiveTools(names: ReadonlyArray<string>): void;
  }

  export function stripFrontmatter(content: string): string;
}

declare module "typebox" {
  export const Type: {
    Object(schema: Record<string, unknown>, options?: Record<string, unknown>): unknown;
    Unsafe?(schema: unknown): unknown;
  };
}
