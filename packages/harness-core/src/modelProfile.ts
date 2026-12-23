// 职责：能力画像的类型、已知模型族的默认表，以及画像到机制开关的纯映射。
// 边界：纯数据与纯函数，不依赖 Pi、网络或文件系统；流程阶段与门禁不在此模块。
// 不变量：画像只携带机制开关（并行、thinking、缓存、窗口、错误分类），绝不携带阶段或门禁字段。

/** 准入三档：A 完整、B 受限、C 不合格。C 档只允许普通对话，拒绝流程模式。 */
export type ConformanceTier = "A" | "B" | "C";

export type ThinkingRoundTrip = "signed" | "encrypted" | "none";

/** 推理档位在协议里的表达方式；none 表示端点不接受档位参数。 */
export type ReasoningMapping = "effort" | "budget" | "none";

/**
 * 画像决定的机制开关。阶段与门禁永远不从这里读取；它们只影响内核如何执行一次回合。
 */
export interface ModelMechanisms {
  /** 单条助手消息里同时发出多个工具调用；false 时串行执行。 */
  readonly parallelToolCalls: boolean;
  /** 长参数写入拆成多个块；false 时一次写完整参数。 */
  readonly chunkedWrites: boolean;
  /** 被拒操作的重试次数记录进画像。 */
  readonly recordDeniedRetries: boolean;
  /** 超限错误按结构化错误码分类；false 时沿用通用分类。 */
  readonly classifiedOverflowErrors: boolean;
  /** thinking 块回传形态；none 时剥离且不要求回传。 */
  readonly thinkingRoundTrip: ThinkingRoundTrip;
  /** 是否发送缓存断点。 */
  readonly cacheControl: boolean;
  /** 上下文窗口（token）；压缩阈值按它的比例计算。 */
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  /** 推理档位的映射方式。 */
  readonly reasoning: ReasoningMapping;
}

/** 画像的完整形状；`tier` 缺席表示该模型还没有跑过准入探针。 */
export interface ModelProfile {
  readonly model: string;
  readonly tier?: ConformanceTier | undefined;
  readonly mechanisms: ModelMechanisms;
  readonly checkedAt?: string | undefined;
}

/** `ModelMechanisms` 的全部键，供 I24 与序列化边界测试守住“只改机制”。 */
export const MODEL_MECHANISM_KEYS = [
  "parallelToolCalls",
  "chunkedWrites",
  "recordDeniedRetries",
  "classifiedOverflowErrors",
  "thinkingRoundTrip",
  "cacheControl",
  "contextWindow",
  "maxOutputTokens",
  "reasoning",
] as const satisfies ReadonlyArray<keyof ModelMechanisms>;

/** 未知模型的保守默认：不并行、不缓存、不假设 thinking 回传形态。 */
export const CONSERVATIVE_MECHANISMS: ModelMechanisms = {
  parallelToolCalls: false,
  chunkedWrites: true,
  recordDeniedRetries: true,
  classifiedOverflowErrors: false,
  thinkingRoundTrip: "none",
  cacheControl: false,
  contextWindow: 32_768,
  maxOutputTokens: 4_096,
  reasoning: "none",
};

interface DefaultModelProfileEntry {
  /** 小写匹配片段；命中即采用，表按数组顺序优先。 */
  readonly matches: ReadonlyArray<string>;
  /** 要求整个模型名相等；用于单个型号，避免把同前缀的其他型号一起改掉。 */
  readonly exact?: true;
  /** `maxOutputTokens` 要写进端点配置；其余画像的值偏保守，写出会调低现有上限。 */
  readonly declareMaxOutputTokens?: true;
  readonly mechanisms: ModelMechanisms;
}

/**
 * 已知模型族的默认机制表。它只描述机制默认值，不代表准入门禁：
 * 没有 `tier` 的画像不会被 C 档拦截，跑过探针后由报告覆盖。
 */
export const DEFAULT_MODEL_PROFILES: ReadonlyArray<DefaultModelProfileEntry> = [
  {
    matches: ["claude", "anthropic"],
    mechanisms: {
      parallelToolCalls: true,
      chunkedWrites: false,
      recordDeniedRetries: false,
      classifiedOverflowErrors: true,
      thinkingRoundTrip: "signed",
      cacheControl: true,
      contextWindow: 200_000,
      maxOutputTokens: 32_000,
      reasoning: "effort",
    },
  },
  {
    matches: ["gpt", "openai", "o3", "o4"],
    mechanisms: {
      parallelToolCalls: true,
      chunkedWrites: false,
      recordDeniedRetries: false,
      classifiedOverflowErrors: true,
      thinkingRoundTrip: "encrypted",
      cacheControl: true,
      contextWindow: 256_000,
      maxOutputTokens: 32_000,
      reasoning: "effort",
    },
  },
  {
    // Berserk 服务端允许 1,048,576 输入与 393,216 输出 tokens。输出按上限预扣费用，
    // 32,768 是有意取的折中：再高会让低余额用户更容易遇到 402。
    matches: ["deepseek-v4.1-flash"],
    exact: true,
    declareMaxOutputTokens: true,
    mechanisms: {
      parallelToolCalls: true,
      chunkedWrites: false,
      recordDeniedRetries: false,
      classifiedOverflowErrors: true,
      thinkingRoundTrip: "none",
      cacheControl: false,
      contextWindow: 1_048_576,
      maxOutputTokens: 32_768,
      reasoning: "effort",
    },
  },
  {
    matches: ["deepseek"],
    mechanisms: {
      parallelToolCalls: true,
      chunkedWrites: false,
      recordDeniedRetries: false,
      classifiedOverflowErrors: true,
      thinkingRoundTrip: "none",
      cacheControl: false,
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      reasoning: "effort",
    },
  },
  {
    matches: ["gemini", "google"],
    mechanisms: {
      parallelToolCalls: true,
      chunkedWrites: false,
      recordDeniedRetries: false,
      classifiedOverflowErrors: true,
      thinkingRoundTrip: "signed",
      cacheControl: false,
      contextWindow: 1_000_000,
      maxOutputTokens: 8_192,
      reasoning: "budget",
    },
  },
];

/** 模型名命中的默认条目；未知模型返回 undefined。 */
export function defaultProfileEntryForModel(model: string): DefaultModelProfileEntry | undefined {
  const normalized = model.trim().toLowerCase();
  return DEFAULT_MODEL_PROFILES.find((candidate) =>
    candidate.matches.some((match) =>
      candidate.exact ? normalized === match : normalized.includes(match),
    ),
  );
}

/** 模型族默认画像；未知模型回退到保守机制，且不带准入档位。 */
export function defaultProfileForModel(model: string): ModelProfile {
  const entry = defaultProfileEntryForModel(model);
  return {
    model: model.trim(),
    mechanisms: { ...(entry?.mechanisms ?? CONSERVATIVE_MECHANISMS) },
  };
}

/** 只复制机制开关；用于把任意来源的画像收敛到受控字段集合。 */
export function copyMechanisms(mechanisms: ModelMechanisms): ModelMechanisms {
  return {
    parallelToolCalls: mechanisms.parallelToolCalls,
    chunkedWrites: mechanisms.chunkedWrites,
    recordDeniedRetries: mechanisms.recordDeniedRetries,
    classifiedOverflowErrors: mechanisms.classifiedOverflowErrors,
    thinkingRoundTrip: mechanisms.thinkingRoundTrip,
    cacheControl: mechanisms.cacheControl,
    contextWindow: mechanisms.contextWindow,
    maxOutputTokens: mechanisms.maxOutputTokens,
    reasoning: mechanisms.reasoning,
  };
}
