// Nitro's runtime has fetch and ReadableStream but no `Response` constructor; the E2EE tunnel
// builds its responses (and serializes URLSearchParams bodies) with one.

type Body = ReadableStream<Uint8Array> | Uint8Array | null;

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

function toBody(body: unknown): { readonly body: Body; readonly contentType: string | null } {
  if (body === null || body === undefined) return { body: null, contentType: null };
  if (typeof body === "string") {
    return { body: new TextEncoder().encode(body), contentType: "text/plain;charset=UTF-8" };
  }
  if (body instanceof URLSearchParams) {
    return {
      body: new TextEncoder().encode(body.toString()),
      contentType: "application/x-www-form-urlencoded;charset=UTF-8",
    };
  }
  if (body instanceof ArrayBuffer)
    return { body: new Uint8Array(body.slice(0)), contentType: null };
  if (ArrayBuffer.isView(body)) {
    return {
      body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice(),
      contentType: null,
    };
  }
  if (body instanceof ReadableStream) return { body, contentType: null };
  throw new TypeError(
    "This runtime's Response accepts only text, bytes, URLSearchParams or streams.",
  );
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Array<Uint8Array> = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    length += value.byteLength;
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });

export class NitroResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly ok: boolean;
  readonly url = "";
  readonly redirected = false;
  readonly type = "default";
  #body: Body;
  #stream: ReadableStream<Uint8Array> | null = null;
  #used = false;

  constructor(body?: unknown, init?: ResponseInit) {
    this.status = init?.status ?? 200;
    const inRange = Number.isInteger(this.status) && this.status >= 200 && this.status <= 599;
    if (!inRange && !NULL_BODY_STATUSES.has(this.status)) {
      throw new RangeError(`Invalid status ${this.status}`);
    }
    const normalized = toBody(body);
    if (normalized.body !== null && NULL_BODY_STATUSES.has(this.status)) {
      throw new TypeError(`Response with status ${this.status} cannot have a body`);
    }
    this.statusText = init?.statusText ?? "";
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = new Headers(init?.headers);
    if (normalized.contentType !== null && !this.headers.has("content-type")) {
      this.headers.set("content-type", normalized.contentType);
    }
    this.#body = normalized.body;
  }

  get body(): ReadableStream<Uint8Array> | null {
    if (this.#body === null) return null;
    this.#stream ??= this.#body instanceof Uint8Array ? streamOf(this.#body) : this.#body;
    return this.#stream;
  }

  get bodyUsed(): boolean {
    return this.#used;
  }

  async #bytes(): Promise<Uint8Array> {
    if (this.#used) throw new TypeError("Response body has already been consumed.");
    this.#used = true;
    const body = this.#stream ?? this.#body;
    if (body === null) return new Uint8Array(0);
    return body instanceof Uint8Array ? body : readAll(body);
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    const bytes = await this.#bytes();
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }

  async bytes(): Promise<Uint8Array> {
    return (await this.#bytes()).slice();
  }

  async text(): Promise<string> {
    return new TextDecoder().decode(await this.#bytes());
  }

  async json(): Promise<unknown> {
    return JSON.parse(await this.text());
  }

  clone(): NitroResponse {
    if (this.#used) throw new TypeError("Response body has already been consumed.");
    const init = { status: this.status, statusText: this.statusText, headers: this.headers };
    if (this.#body === null || this.#body instanceof Uint8Array) {
      return new NitroResponse(this.#body, init);
    }
    const [mine, theirs] = (this.#stream ?? this.#body).tee();
    this.#body = mine;
    this.#stream = mine;
    return new NitroResponse(theirs, init);
  }
}

/** Installs {@linkcode NitroResponse} as `globalThis.Response` when the runtime has none. */
export function installResponse(): void {
  if (typeof globalThis.Response !== "undefined") return;
  (globalThis as { Response: unknown }).Response = NitroResponse;
}
