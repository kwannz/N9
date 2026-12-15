// 职责：为俄罗斯方块静态页面提供零依赖的本地 HTTP 静态服务（仅 GET/HEAD）。
// 边界：只依赖 Node 内置模块（node:http/node:fs/node:path/node:url），只服务 server.mjs 所在目录内的文件。
// 不变量：请求路径经 decodeURIComponent 解码后须同时在词法与 realpath 两层位于根目录内，越界或符号链接逃逸一律 403/404；
// 非 GET/HEAD 返回 405；所有响应携带 Cache-Control: no-store。

import { createServer } from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOST = "127.0.0.1";
const DEFAULT_PORT = 4173;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TEXT_PLAIN = "text/plain; charset=utf-8";

const MIME_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".ico", "image/x-icon"],
]);

function parsePort(raw) {
  if (raw === undefined || raw === "") return DEFAULT_PORT;
  if (!/^[0-9]+$/.test(raw)) return null;
  const port = Number(raw);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function resolvePort() {
  const port = parsePort(process.env.PORT);
  if (port === null) {
    console.error(`无效的 PORT 环境变量: ${JSON.stringify(process.env.PORT)}（需为 1-65535 的整数）`);
    process.exit(1);
  }
  return port;
}

function send(req, res, status, contentType, body, extraHeaders) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": payload.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(req.method === "HEAD" ? undefined : payload);
}

// 返回 { status, message } 表示错误响应，或 { filePath } 表示根目录内可继续 stat 的绝对路径。
function resolveRequestPath(rawUrl) {
  const rawPath = rawUrl.split(/[?#]/, 1)[0];
  if (!rawPath.startsWith("/")) return { status: 400, message: "400 Bad Request\n" };
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { status: 400, message: "400 Bad Request\n" };
  }
  if (decoded.includes("\0")) return { status: 400, message: "400 Bad Request\n" };
  if (decoded !== "/" && decoded.endsWith("/")) return { status: 404, message: "404 Not Found\n" };
  const target = decoded === "/" ? "/index.html" : decoded;
  const filePath = path.resolve(ROOT, `.${target}`);
  const insideRoot = filePath === ROOT || filePath.startsWith(ROOT + path.sep);
  if (!insideRoot) return { status: 403, message: "403 Forbidden\n" };
  return { filePath };
}

// 解析真实路径并确认仍在 root 内（防根目录内符号链接指向外部）；越界返回 null。
async function realPathInsideRoot(filePath, root = ROOT) {
  const [realRoot, realFile] = await Promise.all([realpath(root), realpath(filePath)]);
  const inside = realFile === realRoot || realFile.startsWith(realRoot + path.sep);
  return inside ? realFile : null;
}

async function handleRequest(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(req, res, 405, TEXT_PLAIN, "405 Method Not Allowed\n", { Allow: "GET, HEAD" });
    return;
  }

  const resolved = resolveRequestPath(req.url ?? "/");
  if ("status" in resolved) {
    send(req, res, resolved.status, TEXT_PLAIN, resolved.message);
    return;
  }

  const { filePath } = resolved;
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      send(req, res, 404, TEXT_PLAIN, "404 Not Found\n");
      return;
    }
    console.error(`读取文件信息失败 (${filePath}):`, error);
    send(req, res, 500, TEXT_PLAIN, "500 Internal Server Error\n");
    return;
  }
  if (!info.isFile()) {
    send(req, res, 404, TEXT_PLAIN, "404 Not Found\n");
    return;
  }

  let realFilePath;
  try {
    realFilePath = await realPathInsideRoot(filePath);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      send(req, res, 404, TEXT_PLAIN, "404 Not Found\n");
      return;
    }
    console.error(`解析文件真实路径失败 (${filePath}):`, error);
    send(req, res, 500, TEXT_PLAIN, "500 Internal Server Error\n");
    return;
  }
  if (!realFilePath) {
    send(req, res, 403, TEXT_PLAIN, "403 Forbidden\n");
    return;
  }

  let data;
  try {
    data = await readFile(realFilePath);
  } catch (error) {
    console.error(`读取文件失败 (${realFilePath}):`, error);
    send(req, res, 500, TEXT_PLAIN, "500 Internal Server Error\n");
    return;
  }

  const contentType = MIME_TYPES.get(path.extname(filePath).toLowerCase()) ?? "application/octet-stream";
  send(req, res, 200, contentType, data);
}

function start() {
  const server = createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      console.error("处理请求时发生未捕获错误:", error);
      if (res.headersSent) {
        res.destroy();
      } else {
        send(req, res, 500, TEXT_PLAIN, "500 Internal Server Error\n");
      }
    });
  });

  const port = resolvePort();

  server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      console.error(`端口 ${port} 已被占用（EADDRINUSE）。请关闭占用该端口的进程，或通过 PORT=<其他端口> npm start 重新启动。`);
    } else {
      console.error(`服务器启动失败: ${error.message}`);
    }
    process.exit(1);
  });

  server.listen(port, HOST, () => {
    console.log(`俄罗斯方块已启动: http://${HOST}:${port}`);
    console.log("按 Ctrl+C 停止服务器");
  });
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entryPath === fileURLToPath(import.meta.url)) {
  start();
}

export { MIME_TYPES, handleRequest, parsePort, realPathInsideRoot, resolveRequestPath };
