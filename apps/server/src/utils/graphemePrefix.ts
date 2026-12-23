// 职责：提供服务端共用的字素分割器，供截断标题与摘要时不切断表情和组合字符。
// 边界：apps/server 内部工具；provider-core 有自己的 graphemes.ts，两边不互相引用。
// 不变量：只在首次使用时构造 ICU 分割器，模块加载阶段不得创建 Intl 对象。
let segmenter: Intl.Segmenter | undefined;

// Built on first use: constructing ICU segmenters at import is a measurable share of server cold boot.
export function graphemeSegmenter(): Intl.Segmenter {
  return (segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" }));
}
