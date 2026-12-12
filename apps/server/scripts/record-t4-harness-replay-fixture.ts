// oxlint-disable effecttsgo/global-date effecttsgo/global-fetch effecttsgo/node-builtin-import -- A standalone recording script talks to the chosen endpoint directly.
// 职责：为 T4 Harness 的端点协议录制一条真实流式响应，产出 packages/provider-t4/fixtures 下的夹具。
// 边界：只经 --key-env 从环境取密钥；密钥只进请求头，不进 URL、输出、日志或夹具。
// 不变量（I26）：密钥变量名与目标厂商必须同族；--dry-run 与错误输出永不包含密钥字面量。
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

type Protocol = "openai-chat" | "anthropic" | "openai-responses";

interface ProtocolSpec {
  readonly path: string;
  readonly buildHeaders: (key: string) => Record<string, string>;
  readonly buildBody: (model: string) => unknown;
}

const PROTOCOLS: Record<Protocol, ProtocolSpec> = {
  "openai-chat": {
    path: "/chat/completions",
    buildHeaders: (key) => ({ authorization: `Bearer ${key}`, "content-type": "application/json" }),
    buildBody: (model) => ({
      model,
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "Reply with the single word: ok" }],
    }),
  },
  anthropic: {
    path: "/v1/messages",
    buildHeaders: (key) => ({
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    }),
    buildBody: (model) => ({
      model,
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "Reply with the single word: ok" }],
    }),
  },
  "openai-responses": {
    path: "/responses",
    buildHeaders: (key) => ({ authorization: `Bearer ${key}`, "content-type": "application/json" }),
    buildBody: (model) => ({
      model,
      max_output_tokens: 64,
      stream: true,
      input: [{ role: "user", content: "Reply with the single word: ok" }],
    }),
  },
};

const VENDOR_BY_KEY_ENV: ReadonlyArray<{ readonly pattern: RegExp; readonly host: RegExp }> = [
  { pattern: /DEEPSEEK/i, host: /(^|\.)deepseek\.com$/i },
  { pattern: /ANTHROPIC/i, host: /(^|\.)anthropic\.com$/i },
  { pattern: /OPENAI/i, host: /(^|\.)openai\.com$/i },
  { pattern: /GEMINI|GOOGLE/i, host: /(^|\.)googleapis\.com$/i },
];

function readArg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function requireArg(name: string): string {
  const value = readArg(name);
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`Pass ${name}.`);
  }
  return value;
}

function redact(value: string, key: string): string {
  return value.split(key).join("[redacted]");
}

function assertSameVendor(keyEnv: string, url: URL): void {
  for (const rule of VENDOR_BY_KEY_ENV) {
    if (!rule.pattern.test(keyEnv)) continue;
    if (!rule.host.test(url.hostname)) {
      throw new Error(
        `${keyEnv} belongs to a different vendor than ${url.hostname}; refusing to send the key.`,
      );
    }
  }
}

function joinUrl(baseUrl: string, path: string): URL {
  const base = baseUrl.replace(/\/+$/u, "");
  return new URL(`${base}${path.startsWith("/") ? path : `/${path}`}`);
}

function fixturePath(protocol: Protocol): URL {
  return new URL(
    `../../../packages/provider-t4/fixtures/${protocol.replaceAll("-", "_")}.json`,
    import.meta.url,
  );
}

async function main(): Promise<void> {
  const protocol = requireArg("--protocol") as Protocol;
  const spec = PROTOCOLS[protocol];
  if (spec === undefined) {
    throw new Error(`--protocol must be one of ${Object.keys(PROTOCOLS).join(", ")}.`);
  }
  const keyEnv = requireArg("--key-env");
  const key = process.env[keyEnv];
  if (key === undefined || key.trim().length === 0) {
    throw new Error(`Environment variable ${keyEnv} is empty or missing.`);
  }
  if (/\s/u.test(key)) {
    throw new Error(`${keyEnv} contains whitespace or invisible characters; refusing to send it.`);
  }
  const model = requireArg("--model");
  const url = joinUrl(requireArg("--base-url"), spec.path);
  assertSameVendor(keyEnv, url);
  const body = JSON.stringify(spec.buildBody(model));
  const out = readArg("--out") ?? NodeURL.fileURLToPath(fixturePath(protocol));

  if (process.argv.includes("--dry-run")) {
    process.stdout.write(
      `${JSON.stringify({ protocol, method: "POST", url: url.href, model, out })}\n`,
    );
    return;
  }

  const response = await fetch(url, {
    method: "POST",
    headers: spec.buildHeaders(key),
    body,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Endpoint returned ${response.status}: ${redact(text.slice(0, 500), key)}`);
  }
  const fixture = {
    protocol,
    source: "recorded",
    recordedAt: new Date().toISOString(),
    model,
    status: response.status,
    contentType: response.headers.get("content-type") ?? "text/event-stream",
    body: text,
  };
  await NodeFSP.mkdir(NodePath.dirname(out), { recursive: true });
  await NodeFSP.writeFile(out, `${JSON.stringify(fixture, null, 2)}\n`, { mode: 0o600 });
  // Read the file back to prove the key never reached it before reporting success.
  const written = await NodeFSP.readFile(out, "utf8");
  if (written.includes(key)) {
    throw new Error("Recorded fixture contains the API key; refusing to keep it.");
  }
  process.stdout.write(`${JSON.stringify({ protocol, url: url.href, out, bytes: text.length })}\n`);
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
