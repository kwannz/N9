import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/N9Highlights";

/** apps/mobile's @pierre/highlights lexer (modules/n9-highlights), compiled to C with wasm2c. */
@iOS({
  language: "c++",
  implementation: { include: '"HybridN9Highlights.hpp"', className: "HybridN9Highlights" },
})
@Android({
  language: "c++",
  implementation: { include: '"HybridN9Highlights.hpp"', className: "HybridN9Highlights" },
})
export declare class N9Highlights extends HybridObject {
  public constructor();

  /**
   * Lexes `source` with @pierre/highlights language `language`. Returns
   * `(endUtf16, tokenId)` uint32 pairs, where token ID 0xffffffff ends a line,
   * or undefined when the lexer could not run.
   */
  tokenize(source: string, language: number): ArrayBuffer | undefined;
}
