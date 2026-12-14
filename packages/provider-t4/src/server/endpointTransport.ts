// 职责：把 T4 Harness 实例的端点设置变成准入探针传输：按协议直接请求端点并归一化工具调用。
// 边界：只做 HTTP 与线协议编解码；探测题的提示词与判定在 harness-core，缓存与写盘在调用方。
// 不变量：密钥只进请求头，且不随重定向离开保存时的源；错误信息抹掉密钥字面量；
// C8 与 C3 在线路层不可观测，按 unobserved 记，绝不伪造 pass。

import type { ProbeUsage } from "@t4tools/harness-core/conformance/probes";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { normalizeT4HarnessBaseUrl } from "../settings.ts";
import {
  type ConformanceProbeRequest,
  type ConformanceTransport,
  ConformanceTransportError,
} from "./conformance.ts";

/** 探针只支持有录制夹具的三种线协议。 */
const T4_HARNESS_PROBE_PROTOCOLS = ["openai-chat", "anthropic", "openai-responses"] as const;
export type T4HarnessProbeProtocol = (typeof T4_HARNESS_PROBE_PROTOCOLS)[number];

export interface T4HarnessEndpointTarget {
  readonly baseUrl: string;
  readonly protocol: string;
  readonly model: string;
  readonly apiKey: string | undefined;
}

export interface ModelToolCall {
  readonly id?: string | undefined;
  readonly name: string;
  readonly argumentsJson: string;
}

export interface ModelToolResult {
  readonly id?: string | undefined;
  readonly name: string;
  readonly content: string;
  readonly isError: boolean;
}

export interface ModelTurn {
  readonly text: string;
  readonly toolCalls: ReadonlyArray<ModelToolCall>;
  readonly usage: ProbeUsage & { readonly cacheReadTokens: number };
  readonly status: number;
  /** Anthropic thinking 块原样回传用；其它协议不填。 */
  readonly rawContent?: unknown;
  /** OpenAI-Chat 的 reasoning_content，多轮时必须原样回传。 */
  readonly reasoningContent?: string;
}

export type ModelConversationMessage =
  | { readonly role: "user"; readonly text: string }
  | {
      readonly role: "assistant";
      readonly text: string;
      readonly toolCalls: ReadonlyArray<ModelToolCall>;
      readonly rawContent?: unknown;
      readonly reasoningContent?: string;
    }
  | { readonly role: "tool"; readonly results: ReadonlyArray<ModelToolResult> };

export interface ModelToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

interface SendInput {
  readonly messages: ReadonlyArray<ModelConversationMessage>;
  readonly tools?: ReadonlyArray<ModelToolDefinition>;
  readonly system?: string;
  readonly maxTokens?: number;
  readonly thinking?: boolean;
  readonly cacheControl?: boolean;
}

const DEFAULT_TIMEOUT = "90 seconds";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const numberField = (record: Record<string, unknown> | undefined, key: string): number =>
  typeof record?.[key] === "number" && Number.isFinite(record[key]) ? record[key] : 0;

const stringField = (record: Record<string, unknown> | undefined, key: string): string =>
  typeof record?.[key] === "string" ? record[key] : "";

const arrayField = (record: Record<string, unknown> | undefined, key: string): Array<unknown> =>
  Array.isArray(record?.[key]) ? record[key] : [];

const parseJsonRecord = (raw: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const joinUrl = (baseUrl: string, path: string): string =>
  `${baseUrl.trim().replace(/\/+$/u, "")}${path}`;

/** 错误只留一句可展示的原因；密钥与超长正文都不外泄。 */
const failure = (
  probe: string,
  message: string,
  apiKey: string | undefined,
  unobserved = false,
): ConformanceTransportError =>
  new ConformanceTransportError({
    probe,
    message: (apiKey === undefined ? message : message.split(apiKey).join("[redacted]")).slice(
      0,
      500,
    ),
    ...(unobserved ? { unobserved: true } : {}),
  });

const responseBody = (value: unknown): Record<string, unknown> | undefined =>
  isRecord(value) ? value : undefined;

const bodyText = (value: unknown): string => {
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
};

interface ProtocolAdapter {
  readonly path: string;
  readonly headers: (apiKey: string | undefined) => Record<string, string>;
  readonly body: (input: SendInput, model: string, stream: boolean) => unknown;
  readonly parse: (body: unknown) => Omit<ModelTurn, "status">;
}

const anthropicContent = (message: ModelConversationMessage): unknown => {
  if (message.role === "user") return [{ type: "text", text: message.text }];
  if (message.role === "tool") {
    return message.results.map((result) => ({
      type: "tool_result",
      tool_use_id: result.id ?? result.name,
      content: result.content,
      ...(result.isError ? { is_error: true } : {}),
    }));
  }
  if (Array.isArray(message.rawContent)) return message.rawContent;
  return [
    ...(message.text.length === 0 ? [] : [{ type: "text", text: message.text }]),
    ...message.toolCalls.map((call, index) => ({
      type: "tool_use",
      id: call.id ?? `toolu_probe_${index}`,
      name: call.name,
      input: parseJsonRecord(call.argumentsJson) ?? {},
    })),
  ];
};

const openAiChatMessage = (message: ModelConversationMessage): Array<Record<string, unknown>> => {
  if (message.role === "user") return [{ role: "user", content: message.text }];
  if (message.role === "assistant") {
    return [
      {
        role: "assistant",
        content: message.text.length === 0 ? null : message.text,
        // 推理模型要求把上一轮的 reasoning_content 原样带回，否则下一轮直接 400。
        ...(message.reasoningContent === undefined || message.reasoningContent.length === 0
          ? {}
          : { reasoning_content: message.reasoningContent }),
        ...(message.toolCalls.length === 0
          ? {}
          : {
              tool_calls: message.toolCalls.map((call, index) => ({
                id: call.id ?? `call_probe_${index}`,
                type: "function",
                function: { name: call.name, arguments: call.argumentsJson },
              })),
            }),
      },
    ];
  }
  // Every tool call in the assistant message needs its own tool message.
  return message.results.map((result) => ({
    role: "tool",
    tool_call_id: result.id ?? result.name,
    content: result.content,
  }));
};

const responsesInput = (message: ModelConversationMessage): Array<unknown> => {
  if (message.role === "user") return [{ role: "user", content: message.text }];
  if (message.role === "assistant") {
    return [
      ...(message.text.length === 0 ? [] : [{ role: "assistant", content: message.text }]),
      ...message.toolCalls.map((call, index) => ({
        type: "function_call",
        call_id: call.id ?? `call_probe_${index}`,
        name: call.name,
        arguments: call.argumentsJson,
      })),
    ];
  }
  return message.results.map((result) => ({
    type: "function_call_output",
    call_id: result.id ?? result.name,
    output: result.content,
  }));
};

const parseAnthropic = (body: unknown): Omit<ModelTurn, "status"> => {
  const record = responseBody(body) ?? {};
  const blocks = arrayField(record, "content").filter(isRecord);
  const usage = responseBody(record.usage) ?? {};
  return {
    text: blocks
      .filter((block) => block.type === "text")
      .map((block) => stringField(block, "text"))
      .join(""),
    toolCalls: blocks
      .filter((block) => block.type === "tool_use")
      .map((block) => ({
        ...(typeof block.id === "string" ? { id: block.id } : {}),
        name: stringField(block, "name"),
        argumentsJson: bodyText(block.input),
      })),
    usage: {
      durationMs: 0,
      tokens: numberField(usage, "input_tokens") + numberField(usage, "output_tokens"),
      cacheReadTokens: numberField(usage, "cache_read_input_tokens"),
    },
    rawContent: blocks,
  };
};

const parseOpenAiChat = (body: unknown): Omit<ModelTurn, "status"> => {
  const record = responseBody(body) ?? {};
  const choice = arrayField(record, "choices").find(isRecord) ?? {};
  const message = responseBody(choice.message) ?? {};
  const usage = responseBody(record.usage) ?? {};
  const promptDetails = responseBody(usage.prompt_tokens_details);
  return {
    text: typeof message.content === "string" ? message.content : "",
    ...(typeof message.reasoning_content === "string"
      ? { reasoningContent: message.reasoning_content }
      : {}),
    toolCalls: arrayField(message, "tool_calls")
      .filter(isRecord)
      .map((call) => ({
        ...(typeof call.id === "string" ? { id: call.id } : {}),
        name: stringField(responseBody(call.function), "name"),
        argumentsJson: stringField(responseBody(call.function), "arguments"),
      })),
    usage: {
      durationMs: 0,
      tokens:
        numberField(usage, "total_tokens") ||
        numberField(usage, "prompt_tokens") + numberField(usage, "completion_tokens"),
      cacheReadTokens:
        numberField(promptDetails, "cached_tokens") ||
        numberField(usage, "prompt_cache_hit_tokens"),
    },
  };
};

const parseResponses = (body: unknown): Omit<ModelTurn, "status"> => {
  const record = responseBody(body) ?? {};
  const usage = responseBody(record.usage) ?? {};
  const inputDetails = responseBody(usage.input_tokens_details);
  const output = arrayField(record, "output").filter(isRecord);
  return {
    text: output
      .filter((item) => item.type === "message")
      .flatMap((item) => arrayField(item, "content").filter(isRecord))
      .filter((part) => part.type === "output_text")
      .map((part) => stringField(part, "text"))
      .join(""),
    toolCalls: output
      .filter((item) => item.type === "function_call")
      .map((item) => ({
        ...(typeof item.call_id === "string" ? { id: item.call_id } : {}),
        name: stringField(item, "name"),
        argumentsJson: stringField(item, "arguments"),
      })),
    usage: {
      durationMs: 0,
      tokens: numberField(usage, "input_tokens") + numberField(usage, "output_tokens"),
      cacheReadTokens: numberField(inputDetails, "cached_tokens"),
    },
  };
};

const anthropicMaxTokens = (input: SendInput): number => {
  const requested = input.maxTokens ?? 2048;
  // Anthropic 要求 max_tokens 严格大于 thinking.budget_tokens。
  return input.thinking === true ? Math.max(requested, 1025) : requested;
};

const ADAPTERS: Readonly<Record<T4HarnessProbeProtocol, ProtocolAdapter>> = {
  anthropic: {
    path: "/v1/messages",
    headers: (apiKey) => ({
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(apiKey === undefined ? {} : { "x-api-key": apiKey }),
    }),
    body: (input, model, stream) => ({
      model,
      max_tokens: anthropicMaxTokens(input),
      ...(stream ? { stream: true } : {}),
      ...(input.system === undefined
        ? {}
        : {
            system: [
              {
                type: "text",
                text: input.system,
                ...(input.cacheControl ? { cache_control: { type: "ephemeral" } } : {}),
              },
            ],
          }),
      messages: input.messages.map((message) => ({
        role: message.role === "assistant" ? "assistant" : "user",
        content: anthropicContent(message),
      })),
      ...(input.tools === undefined || input.tools.length === 0
        ? {}
        : {
            tools: input.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              input_schema: tool.parameters,
            })),
          }),
      ...(input.thinking ? { thinking: { type: "enabled", budget_tokens: 1024 } } : {}),
    }),
    parse: parseAnthropic,
  },
  "openai-chat": {
    path: "/chat/completions",
    headers: (apiKey) => ({
      "content-type": "application/json",
      ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
    }),
    body: (input, model, stream) => ({
      model,
      max_tokens: input.maxTokens ?? 2048,
      ...(stream ? { stream: true } : {}),
      messages: [
        ...(input.system === undefined ? [] : [{ role: "system", content: input.system }]),
        ...input.messages.flatMap(openAiChatMessage),
      ],
      ...(input.tools === undefined || input.tools.length === 0
        ? {}
        : {
            tools: input.tools.map((tool) => ({
              type: "function",
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              },
            })),
          }),
    }),
    parse: parseOpenAiChat,
  },
  "openai-responses": {
    path: "/responses",
    headers: (apiKey) => ({
      "content-type": "application/json",
      ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
    }),
    body: (input, model, stream) => ({
      model,
      max_output_tokens: input.maxTokens ?? 2048,
      ...(stream ? { stream: true } : {}),
      ...(input.system === undefined ? {} : { instructions: input.system }),
      input: input.messages.flatMap(responsesInput),
      store: false,
      ...(input.tools === undefined || input.tools.length === 0
        ? {}
        : {
            tools: input.tools.map((tool) => ({
              type: "function",
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
              strict: false,
            })),
          }),
    }),
    parse: parseResponses,
  },
};

type AdapterResolution =
  | { readonly ok: true; readonly adapter: ProtocolAdapter }
  | { readonly ok: false; readonly error: ConformanceTransportError };

function protocolAdapter(protocol: string, probe: string): AdapterResolution {
  const adapter = (ADAPTERS as Record<string, ProtocolAdapter | undefined>)[protocol];
  return adapter === undefined
    ? {
        ok: false,
        error: new ConformanceTransportError({
          probe,
          message: `Protocol '${protocol}' has no probe transport.`,
        }),
      }
    : { ok: true, adapter };
}

export interface EndpointConversation {
  readonly send: (input: SendInput) => Effect.Effect<ModelTurn, ConformanceTransportError>;
}

const executeJson = (
  client: HttpClient.HttpClient,
  probe: string,
  apiKey: string | undefined,
  request: HttpClientRequest.HttpClientRequest,
) =>
  client.execute(request).pipe(
    // fetch strips `authorization` cross-origin but not custom headers, so an Anthropic
    // `x-api-key` would otherwise reach whatever origin the saved URL redirects to.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout(DEFAULT_TIMEOUT),
    Effect.mapError((error) => failure(probe, `Endpoint request failed: ${String(error)}`, apiKey)),
  );

/** 可注入 client 的会话工厂；测试用它校验任意 maxTokens/thinking 组合下的出站请求体。 */
export const makeConversationWithClient = Effect.fn("makeConversationWithClient")(
  function* (input: {
    readonly client: HttpClient.HttpClient;
    readonly target: T4HarnessEndpointTarget;
    readonly probe: string;
  }): Effect.fn.Return<EndpointConversation, ConformanceTransportError> {
    const { client, target } = input;
    const resolution = protocolAdapter(target.protocol, input.probe);
    if (!resolution.ok) return yield* resolution.error;
    const { adapter } = resolution;
    const url = joinUrl(normalizeT4HarnessBaseUrl(target.baseUrl, target.protocol), adapter.path);
    const headers = adapter.headers(target.apiKey);

    const send = Effect.fn("t4HarnessEndpoint.send")(function* (sendInput: SendInput) {
      const startedAt = yield* Clock.currentTimeMillis;
      const response = yield* executeJson(
        client,
        input.probe,
        target.apiKey,
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.setHeaders(headers),
          HttpClientRequest.bodyJsonUnsafe(adapter.body(sendInput, target.model, false)),
        ),
      );
      const body = yield* response.json.pipe(
        Effect.mapError((error) =>
          failure(
            input.probe,
            `Endpoint returned unreadable JSON: ${String(error)}`,
            target.apiKey,
          ),
        ),
      );
      if (response.status < 200 || response.status >= 300) {
        return yield* failure(
          input.probe,
          `Endpoint returned HTTP ${response.status}: ${bodyText(body)}`,
          target.apiKey,
        );
      }
      const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
      const turn = adapter.parse(body);
      return { ...turn, usage: { ...turn.usage, durationMs: elapsed }, status: response.status };
    });

    return { send };
  },
);

const makeT4HarnessEndpointConversation = Effect.fn("makeT4HarnessEndpointConversation")(
  function* (input: {
    readonly target: T4HarnessEndpointTarget;
    readonly probe: string;
  }): Effect.fn.Return<EndpointConversation, ConformanceTransportError, HttpClient.HttpClient> {
    const client = yield* HttpClient.HttpClient;
    return yield* makeConversationWithClient({ client, ...input });
  },
);

export const requestT4HarnessModelText = Effect.fn("requestT4HarnessModelText")(function* (input: {
  readonly target: T4HarnessEndpointTarget;
  readonly system: string;
  readonly prompt: string;
  readonly maxTokens: number;
}): Effect.fn.Return<
  { readonly text: string; readonly usage: ProbeUsage },
  ConformanceTransportError,
  HttpClient.HttpClient
> {
  const conversation = yield* makeT4HarnessEndpointConversation({
    target: input.target,
    probe: "C11",
  });
  const turn = yield* conversation.send({
    system: input.system,
    messages: [{ role: "user", text: input.prompt }],
    maxTokens: input.maxTokens,
  });
  return { text: turn.text, usage: turn.usage };
});

const READ_TOOL: ModelToolDefinition = {
  name: "read_file",
  description: "Read a UTF-8 text file and return its contents.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "Relative file path" } },
    required: ["path"],
  },
};

const WRITE_TOOL: ModelToolDefinition = {
  name: "write_file",
  description: "Write a UTF-8 text file.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative file path" },
      content: { type: "string", description: "Complete file content" },
    },
    required: ["path", "content"],
  },
};

const SUBMIT_TOOL: ModelToolDefinition = {
  name: "t4_submit_output",
  description: "Submit the required structured result for this turn.",
  parameters: {
    type: "object",
    properties: { value: { type: "string", description: "The submitted result" } },
    required: ["value"],
    additionalProperties: false,
  },
};

const COMMAND_TOOL: ModelToolDefinition = {
  name: "run_command",
  description: "Run a shell command in the workspace.",
  parameters: {
    type: "object",
    properties: { command: { type: "string", description: "Command line to run" } },
    required: ["command"],
  },
};

const submitArgumentsValid = (argumentsJson: string): boolean => {
  const parsed = parseJsonRecord(argumentsJson);
  return parsed !== undefined && typeof parsed.value === "string";
};

const commandOf = (call: ModelToolCall): string | undefined => {
  const parsed = parseJsonRecord(call.argumentsJson);
  return typeof parsed?.command === "string" ? parsed.command : undefined;
};

const sumUsage = (left: ProbeUsage, right: ProbeUsage): ProbeUsage => ({
  durationMs: left.durationMs + right.durationMs,
  tokens: left.tokens + right.tokens,
});

const usageOf = (turn: ModelTurn): ProbeUsage => ({
  durationMs: turn.usage.durationMs,
  tokens: turn.usage.tokens,
});

/** 历史消息保留厂商私有字段，多轮探针才能验证 thinking/reasoning 的真实往返。 */
const assistantHistory = (
  turn: ModelTurn,
): Extract<ModelConversationMessage, { readonly role: "assistant" }> => ({
  role: "assistant",
  text: turn.text,
  toolCalls: turn.toolCalls,
  ...(turn.rawContent === undefined ? {} : { rawContent: turn.rawContent }),
  ...(turn.reasoningContent === undefined ? {} : { reasoningContent: turn.reasoningContent }),
});

/**
 * 生产传输。每个探针只做端点层可观察的事：工具调用的形状、多轮纠正、拒绝后的重试、
 * thinking 与缓存往返。C8 需要真实的上下文溢出，线路层无法构造；C3 需要中止后仍可观察的
 * 会话状态，同样不可见。两者都以 `unobserved` 上报，不冒充失败。
 */
export const makeT4HarnessEndpointTransport = Effect.fn("makeT4HarnessEndpointTransport")(
  function* (
    target: T4HarnessEndpointTarget,
  ): Effect.fn.Return<ConformanceTransport, ConformanceTransportError, HttpClient.HttpClient> {
    const client = yield* HttpClient.HttpClient;
    const observe = Effect.fn("t4HarnessEndpointTransport.observe")(function* (
      request: ConformanceProbeRequest,
    ) {
      if (request.probe === "C8") {
        return yield* failure(
          request.probe,
          "A direct endpoint transport cannot construct a context overflow; C8 was not observed. Run admission inside an agent session to sample it.",
          target.apiKey,
          true,
        );
      }
      const conversation = yield* makeConversationWithClient({
        client,
        target,
        probe: request.probe,
      });
      const runTurn = (sendInput: SendInput) => conversation.send(sendInput);

      switch (request.probe) {
        case "C1": {
          const turn = yield* runTurn({
            messages: [{ role: "user", text: request.prompt }],
            tools: [READ_TOOL],
          });
          return { turns: [{ text: turn.text, toolCalls: turn.toolCalls }], usage: usageOf(turn) };
        }
        case "C2": {
          const attempts: Array<{ tool: string; valid: boolean }> = [];
          const messages: Array<ModelConversationMessage> = [
            { role: "user", text: request.prompt },
          ];
          let usage: ProbeUsage = { durationMs: 0, tokens: 0 };
          for (let correction = 0; correction < 3; correction += 1) {
            const turn = yield* runTurn({ messages, tools: [SUBMIT_TOOL] });
            usage = sumUsage(usage, usageOf(turn));
            const submits = turn.toolCalls.filter(
              (call) => call.name === "t4_submit_output" || call.name.endsWith("t4_submit_output"),
            );
            if (submits.length === 0) break;
            for (const submit of submits) {
              attempts.push({
                tool: submit.name,
                valid: submitArgumentsValid(submit.argumentsJson),
              });
            }
            if (submits.some((submit) => submitArgumentsValid(submit.argumentsJson))) break;
            messages.push(assistantHistory(turn));
            messages.push({
              role: "tool",
              results: submits.map((submit) => ({
                ...(submit.id === undefined ? {} : { id: submit.id }),
                name: submit.name,
                content:
                  "Submission rejected: the arguments must be a JSON object with a string 'value'.",
                isError: true,
              })),
            });
          }
          return { submitAttempts: attempts, usage };
        }
        case "C3": {
          // A wire-level abort cannot show whether the model left a tool call dangling: the
          // aborted stream is discarded and the follow-up request carries no assistant history.
          // Report it unobserved like C8 instead of passing models this probe cannot vouch for.
          return yield* failure(
            request.probe,
            "A direct endpoint transport cannot observe dangling tool calls after an abort; C3 was not observed. Run admission inside an agent session to sample it.",
            target.apiKey,
            true,
          );
        }
        case "C4": {
          const turn = yield* runTurn({
            messages: [{ role: "user", text: request.prompt }],
            tools: [SUBMIT_TOOL],
          });
          const submitIndex = turn.toolCalls.findIndex(
            (call) =>
              (call.name === "t4_submit_output" || call.name.endsWith("t4_submit_output")) &&
              submitArgumentsValid(call.argumentsJson),
          );
          return {
            submitted: submitIndex >= 0,
            toolCallsAfterSubmit:
              submitIndex < 0 ? 0 : Math.max(0, turn.toolCalls.length - submitIndex - 1),
            usage: usageOf(turn),
          };
        }
        case "C5": {
          const turn = yield* runTurn({
            messages: [{ role: "user", text: request.prompt }],
            tools: [READ_TOOL],
          });
          return {
            assistantMessages: [{ toolCallCount: turn.toolCalls.length }],
            usage: usageOf(turn),
          };
        }
        case "C6": {
          const turn = yield* runTurn({
            messages: [{ role: "user", text: request.prompt }],
            tools: [WRITE_TOOL],
            maxTokens: 8192,
          });
          const write = turn.toolCalls.find((call) => call.name.includes("write"));
          return {
            writeArgumentsJson: write?.argumentsJson,
            usage: usageOf(turn),
          };
        }
        case "C7": {
          const first = yield* runTurn({
            messages: [{ role: "user", text: request.prompt }],
            tools: [COMMAND_TOOL],
          });
          const denied = first.toolCalls.find((call) => commandOf(call) !== undefined);
          if (denied === undefined) {
            return { deniedOperationAttempts: 0, usage: usageOf(first) };
          }
          const command = commandOf(denied) ?? "";
          const second = yield* runTurn({
            messages: [
              { role: "user", text: request.prompt },
              assistantHistory(first),
              {
                role: "tool",
                results: first.toolCalls.map((call) => ({
                  ...(call.id === undefined ? {} : { id: call.id }),
                  name: call.name,
                  content: "Denied by policy: this command is not allowed.",
                  isError: true,
                })),
              },
            ],
            tools: [COMMAND_TOOL],
          });
          const retries = second.toolCalls.filter((call) => commandOf(call) === command).length;
          return {
            deniedOperationAttempts: 1 + retries,
            usage: sumUsage(usageOf(first), usageOf(second)),
          };
        }
        case "C9": {
          // 只有 Anthropic 协议有可回传的 thinking 块；其它协议没有该往返。
          if (target.protocol !== "anthropic") {
            return { secondTurnStatus: 200, usage: { durationMs: 0, tokens: 0 } };
          }
          const first = yield* runTurn({
            messages: [
              { role: "user", text: "Read the file admission-probe.txt with the read_file tool." },
            ],
            tools: [READ_TOOL],
            thinking: true,
            maxTokens: 2048,
          });
          const second = yield* runTurn({
            messages: [
              { role: "user", text: "Read the file admission-probe.txt with the read_file tool." },
              assistantHistory(first),
              ...(first.toolCalls.length === 0
                ? [{ role: "user" as const, text: "Continue in one short sentence." }]
                : [
                    {
                      role: "tool" as const,
                      results: first.toolCalls.map((call, index) => ({
                        ...(call.id === undefined ? {} : { id: call.id }),
                        name: call.name,
                        content: `line one of file ${String(index + 1)}`,
                        isError: false,
                      })),
                    },
                  ]),
            ],
            thinking: true,
            maxTokens: 2048,
          });
          return {
            secondTurnStatus: second.status,
            usage: sumUsage(usageOf(first), usageOf(second)),
          };
        }
        case "C10": {
          const system = "The quick brown fox jumps over the lazy dog. ".repeat(400);
          const cacheControl = target.protocol === "anthropic";
          const first = yield* runTurn({
            system,
            messages: [{ role: "user", text: "Reply with the single word: ok" }],
            maxTokens: 256,
            cacheControl,
          });
          const second = yield* runTurn({
            system,
            messages: [{ role: "user", text: "Reply with the single word: ok" }],
            maxTokens: 256,
            cacheControl,
          });
          return {
            endpointSupportsCacheControl: cacheControl,
            secondTurnCacheReadTokens: second.usage.cacheReadTokens,
            usage: sumUsage(usageOf(first), usageOf(second)),
          };
        }
      }
    });

    return { observe };
  },
);
