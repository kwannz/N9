// 职责：验证 server.mjs 的路径解析、realpath 越界防护与 handleRequest 的 GET/HEAD/方法/错误响应。
// 边界：不监听端口、不发网络请求；直接调用导出的 resolveRequestPath/realPathInsideRoot/handleRequest，临时文件只写入系统临时目录。
// 核心不变量：词法越界与符号链接逃逸均被拒绝；尾斜杠非根路径返回 404；所有响应带 Cache-Control: no-store。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleRequest, parsePort, realPathInsideRoot, resolveRequestPath } from "../server.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function createResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: undefined,
    headersSent: false,
    ended: false,
    destroy() {},
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(payload) {
      this.body = payload;
      this.ended = true;
    },
  };
}

async function request(method, url) {
  const res = createResponse();
  await handleRequest({ method, url }, res);
  return res;
}

test("parsePort：默认端口与十进制 1-65535 校验", () => {
  assert.equal(parsePort(undefined), 4173);
  assert.equal(parsePort(""), 4173);
  assert.equal(parsePort("3000"), 3000);
  assert.equal(parsePort("65535"), 65535);
  for (const bad of ["0", "65536", "-1", "1.5", "3e3", "0x10", "+3000", " 3000", "3000 ", "abc", "1e2"]) {
    assert.equal(parsePort(bad), null, `PORT=${JSON.stringify(bad)} 应被拒绝`);
  }
});

test("resolveRequestPath：根路径、静态资源与常见非法输入", () => {
  assert.deepEqual(resolveRequestPath("/"), { filePath: path.join(ROOT, "index.html") });
  assert.deepEqual(resolveRequestPath("/?v=1"), { filePath: path.join(ROOT, "index.html") });
  assert.deepEqual(resolveRequestPath("/src/engine.js"), {
    filePath: path.join(ROOT, "src", "engine.js"),
  });
  assert.equal(resolveRequestPath("index.html").status, 400);
  assert.equal(resolveRequestPath("/%E0%A4%A").status, 400);
  assert.equal(resolveRequestPath("/%00").status, 400);
  assert.equal(resolveRequestPath("/../package.json").status, 403);
  assert.equal(resolveRequestPath("/..%2f..%2fetc%2fpasswd").status, 403);
  assert.equal(resolveRequestPath("/index.html/").status, 404);
  assert.equal(resolveRequestPath("/src/").status, 404);
});

test("realPathInsideRoot：允许根内文件/链接，拒绝指向根外的符号链接", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "tetris-server-"));
  try {
    const root = path.join(temp, "root");
    await mkdir(root);
    const insideFile = path.join(root, "inside.txt");
    const outsideFile = path.join(temp, "outside.txt");
    await writeFile(insideFile, "inside");
    await writeFile(outsideFile, "outside");
    const linkInside = path.join(root, "alias.txt");
    const linkOutside = path.join(root, "escape.txt");
    await symlink(insideFile, linkInside);
    await symlink(outsideFile, linkOutside);

    const insideReal = await realpath(insideFile);
    assert.equal(await realPathInsideRoot(insideFile, root), insideReal);
    assert.equal(await realPathInsideRoot(linkInside, root), insideReal);
    assert.equal(await realPathInsideRoot(linkOutside, root), null);
    await assert.rejects(
      () => realPathInsideRoot(path.join(root, "missing.txt"), root),
      (error) => error.code === "ENOENT",
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("handleRequest：GET/HEAD/405/404/403 与响应头", async () => {
  const index = await request("GET", "/");
  assert.equal(index.statusCode, 200);
  assert.match(index.headers["Content-Type"], /^text\/html; charset=utf-8$/);
  assert.equal(index.headers["Cache-Control"], "no-store");
  assert.equal(index.headers["X-Content-Type-Options"], "nosniff");
  assert.ok(Buffer.isBuffer(index.body));
  assert.match(index.body.toString("utf8"), /<!doctype html>/i);

  const head = await request("HEAD", "/src/engine.js");
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers["Content-Type"], "text/javascript; charset=utf-8");
  assert.equal(head.body, undefined);
  assert.ok(Number(head.headers["Content-Length"]) > 0);

  const engine = await request("GET", "/src/engine.js");
  assert.equal(engine.statusCode, 200);
  assert.match(engine.body.toString("utf8"), /export function createGame/);

  const post = await request("POST", "/");
  assert.equal(post.statusCode, 405);
  assert.equal(post.headers.Allow, "GET, HEAD");

  assert.equal((await request("GET", "/index.html/")).statusCode, 404);
  assert.equal((await request("GET", "/missing.js")).statusCode, 404);
  assert.equal((await request("GET", "/../package.json")).statusCode, 403);
  assert.equal((await request("GET", "/%E0%A4%A")).statusCode, 400);
});
