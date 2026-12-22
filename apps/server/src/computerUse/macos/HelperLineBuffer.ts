// 职责：把助手 socket 的字节流切成按行分隔的 JSON 文本。
// 边界：纯内存结构，不解析 JSON；超限后由 HelperSession 断开连接。
// 不变量：未完成的行最多缓存 maxBytes 字节；分块只在遇到换行时拼接一次，避免大截图触发 O(n²) 复制。
export class HelperLineBuffer {
  readonly #maxBytes: number;
  #chunks: Array<Buffer> = [];
  #bytes = 0;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  /** Returns the completed lines, or null once a line is over the limit. */
  push(chunk: Buffer): ReadonlyArray<string> | null {
    const lines: Array<string> = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const part = chunk.subarray(start, newline === -1 ? chunk.length : newline);
      this.#bytes += part.length;
      if (this.#bytes > this.#maxBytes) return null;
      this.#chunks.push(part);
      if (newline === -1) break;
      const line = Buffer.concat(this.#chunks, this.#bytes).toString("utf8");
      this.#chunks = [];
      this.#bytes = 0;
      if (line.trim() !== "") lines.push(line);
      start = newline + 1;
    }
    return lines;
  }
}
