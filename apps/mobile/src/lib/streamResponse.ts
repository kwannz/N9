// 职责：让 React Native 的 Response 接受 ReadableStream 响应体；它原本会把流变成字符串 "[object ReadableStream]"。
// 边界：只处理以流构造的情况，其余仍由平台的 Response 处理；端到端加密通道靠它把解密后的数据交给调用方。
// 不变量：响应体只能读一次；instanceof Response 和静态方法不变。
type ResponseConstructor = typeof Response;

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Array<Uint8Array> = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    length += value.byteLength;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function streamResponse(
  Platform: ResponseConstructor,
  body: ReadableStream<Uint8Array>,
  init: ResponseInit | undefined,
): Response {
  let used = false;
  const bytes = () => {
    if (used || body.locked) return Promise.reject(new TypeError("Body has already been read."));
    used = true;
    return readAll(body);
  };
  const text = async () => new TextDecoder().decode(await bytes());
  return Object.defineProperties(new Platform(null, init), {
    body: { value: body },
    bodyUsed: { get: () => used || body.locked },
    bytes: { value: bytes },
    arrayBuffer: { value: async () => (await bytes()).buffer },
    text: { value: text },
    json: { value: async (): Promise<unknown> => JSON.parse(await text()) },
  });
}

export function withStreamBodies(Platform: ResponseConstructor): ResponseConstructor {
  return new Proxy(Platform, {
    construct: (target, args: ConstructorParameters<ResponseConstructor>, newTarget) =>
      args[0] instanceof ReadableStream
        ? streamResponse(target, args[0], args[1])
        : (Reflect.construct(target, args, newTarget) as Response),
  });
}
