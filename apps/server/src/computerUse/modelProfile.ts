// 职责：把调用线程的 (driver, model) 映射为 computer use 的观察方式：是否发截图、截图尺寸与格式、树文本预算、是否发树差异。
// 边界：纯函数，不读设置也不碰桌面；截图坐标的换算在 mcp/toolkits/computer/coordinates.ts。
// 不变量：发出的截图不会再被模型侧缩小（否则像素坐标失真）；未知模型得到可用的保守默认值，绝不拒绝。
// 每条驱动规则都注明出处；模型的读图能力与尺寸上限在 @n9tools/provider-core 的 modelVision.ts。

import {
  DEFAULT_IMAGE_MAX_EDGE,
  type ModelVision,
  modelVision,
} from "@n9tools/provider-core/server/modelVision";

export type ComputerImageSupport =
  /** `certain`: the model is known to read images. Otherwise its app decides whether to pass them. */
  | { readonly readable: true; readonly certain: boolean }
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
  // provider-n9 modelsConfig.ts declares image input for the models modelVision.ts knows; Pi
  // replaces images with a note for every other one.
  n9: { images: "forwards", textBudgetBytes: DEFAULT_TEXT_BUDGET },
  // Meta's docs: "Only include images in user-role messages".
  muse: { images: "drops", textBudgetBytes: DEFAULT_TEXT_BUDGET },
};

const imageSupport = (driver: DriverRule, model: ModelVision | undefined): ComputerImageSupport => {
  if (driver.images === "drops") return { readable: false, because: "driver" };
  if (model !== undefined) {
    return model.images ? { readable: true, certain: true } : { readable: false, because: "model" };
  }
  // An image sent to a model that cannot read it can fail the whole turn, so only a driver that
  // withholds it itself may carry one to an unknown model.
  return driver.images === "filters"
    ? { readable: true, certain: false }
    : { readable: false, because: "unknown" };
};

export const computerModelProfile = (input: ComputerModelProfileInput): ComputerModelProfile => {
  const driver =
    input.driver !== undefined && Object.hasOwn(DRIVERS, input.driver)
      ? DRIVERS[input.driver]!
      : UNKNOWN_DRIVER;
  const model = modelVision(input.model);
  return {
    images: imageSupport(driver, model),
    screenshotMaxEdge: model?.maxEdge ?? DEFAULT_IMAGE_MAX_EDGE,
    // The helpers shrink a PNG over their size cap, which costs more detail than JPEG does.
    screenshotFormat: "jpeg",
    textBudgetBytes: driver.textBudgetBytes,
    treeDiff: model?.followsDiffs ?? false,
  };
};
