// 职责：把调用线程的 (driver, model) 映射为 computer use 的观察方式：是否发截图、截图尺寸与格式、树文本预算、是否发树差异。
// 边界：纯函数，不读设置也不碰桌面；截图坐标的换算在 mcp/toolkits/computer/coordinates.ts。
// 不变量：发出的截图不会再被模型侧缩小（否则像素坐标失真）；未知模型得到可用的保守默认值，绝不拒绝。
// 每条上限都注明出处；没有出处的模型一律走默认值，不猜测。

export type ComputerImageSupport =
  | { readonly readable: true }
  /** `driver`: the agent's app drops tool images. `model`: the model reads text only. */
  | { readonly readable: false; readonly because: "driver" | "model" | "unknown" };

export interface ComputerModelProfile {
  readonly images: ComputerImageSupport;
  /** Longest screenshot edge that no square or narrower image loses pixels at on the model's side. */
  readonly screenshotMaxEdge: number;
  readonly screenshotFormat: "png" | "jpeg";
  /** UTF-8 bytes one tool result's text may use. */
  readonly textBudgetBytes: number;
  readonly treeDiff: boolean;
}

export interface ComputerModelProfileInput {
  readonly driver: string | undefined;
  readonly model: string;
}

const DEFAULT_MAX_EDGE = 1280;

interface DriverRule {
  /**
   * `forwards`: tool images reach the model. `filters`: they do, and the app itself withholds them
   * from a model that cannot read them, so an unknown model is safe. `drops`: they never arrive.
   */
  readonly images: "forwards" | "filters" | "drops";
  readonly textBudgetBytes: number;
}

const DEFAULT_TEXT_BUDGET = 10_000;

const UNKNOWN_DRIVER: DriverRule = { images: "drops", textBudgetBytes: DEFAULT_TEXT_BUDGET };

const DRIVERS: Readonly<Record<string, DriverRule>> = {
  // Claude Code moves larger MCP text to a file, see MAX_SNAPSHOT_TEXT_BYTES in McpHttpServer.ts.
  claudeAgent: { images: "forwards", textBudgetBytes: 20_000 },
  // codex-rs CallToolResult::as_function_call_output_payload: images arrive only when the result
  // has no structuredContent. Text is cut near 10k tokens.
  codex: { images: "forwards", textBudgetBytes: 20_000 },
  // cursor.com/docs MCP page: "If the model supports images, it analyzes them".
  cursor: { images: "filters", textBudgetBytes: DEFAULT_TEXT_BUDGET },
  // opencode docs: a model without image input gets a note instead.
  opencode: { images: "filters", textBudgetBytes: DEFAULT_TEXT_BUDGET },
  // N9's Pi extension forwards MCP image blocks; Pi downgrades them for text-only models.
  pi: { images: "filters", textBudgetBytes: DEFAULT_TEXT_BUDGET },
  // McpToolExposure.ts: Antigravity moves inline results past about 10 KB to a file.
  antigravity: { images: "forwards", textBudgetBytes: 8_000 },
  // provider-n9 modelsConfig.ts declares no image input, and Pi then replaces images with a note.
  n9: { images: "drops", textBudgetBytes: DEFAULT_TEXT_BUDGET },
  // Meta's docs: "Only include images in user-role messages".
  muse: { images: "drops", textBudgetBytes: DEFAULT_TEXT_BUDGET },
};

interface ModelRule {
  readonly images: boolean;
  readonly maxEdge: number;
  readonly treeDiff: boolean;
}

const TEXT_ONLY: ModelRule = { images: false, maxEdge: DEFAULT_MAX_EDGE, treeDiff: false };
const readsImages = (maxEdge = DEFAULT_MAX_EDGE, treeDiff = false): ModelRule => ({
  images: true,
  maxEdge,
  treeDiff,
});

const CLAUDE_FAMILY = "(?:opus|sonnet|haiku|fable|mythos)";
const CLAUDE_VERSIONS = [
  new RegExp(`${CLAUDE_FAMILY}-(\\d{1,2})(?:[.-](\\d{1,2}))?(?!\\d)`),
  new RegExp(`claude-(\\d{1,2})(?:[.-](\\d{1,2}))?-${CLAUDE_FAMILY}`),
];

/**
 * platform.claude.com/docs vision: Claude 4.7 and later keep 4,784 patches of 28 px, earlier models
 * 1,568 patches (39 x 39, so 1092 px square). An id without a version gets the smaller size.
 * The larger tier stops at 1568 px, well under its limit, to keep the token cost down.
 */
const claudeRule = (id: string): ModelRule => {
  const version = CLAUDE_VERSIONS.map((pattern) => pattern.exec(id)).find((match) => match);
  const major = Number(version?.[1] ?? 0);
  const minor = Number(version?.[2] ?? 0);
  return readsImages(major > 4 || (major === 4 && minor >= 7) ? 1568 : 1092, true);
};

const MODELS: ReadonlyArray<readonly [RegExp, ModelRule | ((id: string) => ModelRule)]> = [
  [new RegExp(`^claude|^${CLAUDE_FAMILY}(?:-|$)`), claudeRule],
  // openai.com/index/introducing-gpt-5-3-codex-spark: text only.
  [/^gpt-.*-spark/, TEXT_ONLY],
  // developers.openai.com images-vision: these keep 2,500 patches of 32 px (50 x 50, 1600 px square).
  [/^gpt-(?:5\.[4-9]|6-astra)/, readsImages(1600, true)],
  // Their model pages list image input, but the sizing table does not name them.
  [/^gpt-6/, readsImages(DEFAULT_MAX_EDGE, true)],
  // api-docs.deepseek.com/guides/vision: resized to an area of about 1300 x 1300.
  [/^deepseek-flash/, readsImages(1280)],
  // api-docs.deepseek.com/api/create-message: no image input.
  [/^deepseek-v4-pro/, TEXT_ONLY],
  // aistudio.google.com/docs/image-understanding: image input, no pixel cap given.
  [/^gemini-/, readsImages(DEFAULT_MAX_EDGE, true)],
  // platform.kimi.ai: image input up to 4096 x 2160.
  [/^kimi-k3/, readsImages()],
  // docs.z.ai: GLM-5.3-flash, 5.4 and 5V read images; GLM-5, 5.1, 5.2 and 5.3 do not.
  [/^glm-(?:5\.3-flash|5\.4|5v)/, readsImages()],
  [/^glm-5(?:\.[1-3])?$/, TEXT_ONLY],
  // platform.minimax.io: text and image input.
  [/^minimax-m3/, readsImages()],
  // cursor.com/docs model page lists images for it.
  [/^composer-2\.5/, readsImages()],
];

/** `openai/GPT-6-Astra[1m]` and `gpt-6-astra` are the same model. */
const modelId = (model: string) =>
  model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, "")
    .split("/")
    .at(-1)!;

const modelRule = (model: string): ModelRule | undefined => {
  const id = modelId(model);
  const rule = MODELS.find(([pattern]) => pattern.test(id))?.[1];
  return typeof rule === "function" ? rule(id) : rule;
};

const imageSupport = (driver: DriverRule, model: ModelRule | undefined): ComputerImageSupport => {
  if (driver.images === "drops") return { readable: false, because: "driver" };
  if (model !== undefined) {
    return model.images ? { readable: true } : { readable: false, because: "model" };
  }
  // An image sent to a model that cannot read it can fail the whole turn, so only a driver that
  // withholds it itself may carry one to an unknown model.
  return driver.images === "filters" ? { readable: true } : { readable: false, because: "unknown" };
};

export const computerModelProfile = (input: ComputerModelProfileInput): ComputerModelProfile => {
  const driver =
    input.driver !== undefined && Object.hasOwn(DRIVERS, input.driver)
      ? DRIVERS[input.driver]!
      : UNKNOWN_DRIVER;
  const model = modelRule(input.model);
  return {
    images: imageSupport(driver, model),
    screenshotMaxEdge: model?.maxEdge ?? DEFAULT_MAX_EDGE,
    // The helpers shrink a PNG over their size cap, which costs more detail than JPEG does.
    screenshotFormat: "jpeg",
    textBudgetBytes: driver.textBudgetBytes,
    treeDiff: model?.treeDiff ?? false,
  };
};
