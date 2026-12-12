import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T4Highlights";

/** apps/mobile's @pierre/highlights lexer (modules/t4-highlights), compiled to C with wasm2c. */
@iOS({
  language: "c++",
  implementation: { include: '"HybridT4Highlights.hpp"', className: "HybridT4Highlights" },
})
@Android({
  language: "c++",
  implementation: { include: '"HybridT4Highlights.hpp"', className: "HybridT4Highlights" },
})
export declare class T4Highlights extends HybridObject {
  public constructor();

  /**
   * Lexes `source` with @pierre/highlights language `language`. Returns
   * `(endUtf16, tokenId)` uint32 pairs, where token ID 0xffffffff ends a line,
   * or undefined when the lexer could not run.
   */
  tokenize(source: string, language: number): ArrayBuffer | undefined;
}
