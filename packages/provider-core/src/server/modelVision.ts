// 职责：登记已知模型能否读图、图片多大不会被模型侧缩小、能否只看差异；computer use 与 N9 Harness 共用这一份事实。
// 边界：纯函数，只看模型 id；驱动是否转发工具图片由 apps/server 的 computerUse/modelProfile.ts 判断。
// 不变量：每条都注明出处；没有出处的模型返回 undefined，调用方走保守默认值，不猜测。

/** For a model of unknown size: the smallest size of any current Claude model, see claudeRule. */
export const DEFAULT_IMAGE_MAX_EDGE = 1092;
/** For a model whose documented limit is at least this; larger images only cost more tokens. */
const COMFORTABLE_MAX_EDGE = 1280;

export interface ModelVision {
  readonly images: boolean;
  /** Longest edge that no square or narrower image loses pixels at on the model's side. */
  readonly maxEdge: number;
  /** Whether the model works from a list of changes instead of the whole text. */
  readonly followsDiffs: boolean;
}

const TEXT_ONLY: ModelVision = {
  images: false,
  maxEdge: DEFAULT_IMAGE_MAX_EDGE,
  followsDiffs: false,
};
const readsImages = (maxEdge = DEFAULT_IMAGE_MAX_EDGE, followsDiffs = false): ModelVision => ({
  images: true,
  maxEdge,
  followsDiffs,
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
const claudeRule = (id: string): ModelVision => {
  const version = CLAUDE_VERSIONS.map((pattern) => pattern.exec(id)).find((match) => match);
  const major = Number(version?.[1] ?? 0);
  const minor = Number(version?.[2] ?? 0);
  return readsImages(major > 4 || (major === 4 && minor >= 7) ? 1568 : 1092, true);
};

const MODELS: ReadonlyArray<readonly [RegExp, ModelVision | ((id: string) => ModelVision)]> = [
  [new RegExp(`^claude|^${CLAUDE_FAMILY}(?:-|$)`), claudeRule],
  // openai.com/index/introducing-gpt-5-3-codex-spark: text only.
  [/^gpt-.*-spark/, TEXT_ONLY],
  // developers.openai.com images-vision: these keep 2,500 patches of 32 px (50 x 50, 1600 px square).
  [/^gpt-(?:5\.[4-9]|6-astra)/, readsImages(1600, true)],
  // The same page: 6,144 patches within 2048 px.
  [/^gpt-(?:5\.2|4\.1-mini)/, readsImages(1600, true)],
  // Its model page lists image input, but the sizing table does not name it.
  [/^gpt-5\.3-codex/, readsImages(DEFAULT_IMAGE_MAX_EDGE, true)],
  // The same page: sized by tiles, which scale the shortest side down to 768 px.
  [/^gpt-(?:4o|4\.1|5(?:\.1)?)(?:-|$)/, readsImages(768, true)],
  // Not in the sizing table either, but every GPT there from 5.2 on keeps more than this.
  [/^gpt-6/, readsImages(COMFORTABLE_MAX_EDGE, true)],
  // api-docs.deepseek.com/guides/vision: resized to an area of about 1300 x 1300.
  [/^deepseek-flash/, readsImages(COMFORTABLE_MAX_EDGE)],
  // api-docs.deepseek.com/api/create-message: no image input.
  [/^deepseek-v4-pro/, TEXT_ONLY],
  // aistudio.google.com/docs/image-understanding: image input, no pixel cap given.
  // Antigravity's default alias names no model; its default is a Gemini model.
  [/^gemini-|^antigravity-default$/, readsImages(COMFORTABLE_MAX_EDGE, true)],
  // platform.kimi.ai: image input up to 4096 x 2160.
  [/^kimi-k3/, readsImages(COMFORTABLE_MAX_EDGE)],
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

/** Undefined for a model with no published fact here. */
export const modelVision = (model: string): ModelVision | undefined => {
  const id = modelId(model);
  const rule = MODELS.find(([pattern]) => pattern.test(id))?.[1];
  return typeof rule === "function" ? rule(id) : rule;
};
