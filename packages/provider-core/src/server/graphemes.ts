// 职责：提供 provider-core 共用的字素分割器，供截断报错、标题与文本时不切断表情和组合字符。
// 边界：各适配器共享层；不依赖 apps/server。
// 不变量：只在首次使用时构造 ICU 分割器，模块加载阶段不得创建 Intl 对象。
let segmenter: Intl.Segmenter | undefined;

// Built on first use: constructing ICU segmenters at import is a measurable share of server cold boot.
export function graphemeSegmenter(): Intl.Segmenter {
  return (segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" }));
}
