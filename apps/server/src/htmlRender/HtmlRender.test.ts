// oxlint-disable effecttsgo/node-builtin-import -- plain local servers stand in for LAN services.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@n9tools/contracts";
import * as McpProviderSessions from "@n9tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { symlinksSupported } from "@n9tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as NodeFS from "node:fs";
import * as NodeDgram from "node:dgram";
import * as NodeHttp from "node:http";
import * as NodeURL from "node:url";
import { vi } from "vite-plus/test";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as HtmlRender from "./HtmlRender.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";

const TEST_BROWSER_ENV = "N9CODE_TEST_HEADLESS_SHELL";

const layerHtmlRender = (
  executable?: string,
  installed: Effect.Effect<Option.Option<string>> = Effect.succeed(
    Option.fromUndefinedOr(executable),
  ),
) =>
  HtmlRender.layer.pipe(
    Layer.provideMerge(ThreadViewers.layer),
    Layer.provide(
      Layer.succeed(
        PreviewBrowser.PreviewBrowser,
        PreviewBrowser.PreviewBrowser.of({
          executable:
            executable === undefined
              ? Effect.die("This test has no preview browser.")
              : Effect.succeed(executable),
          installed,
        }),
      ),
    ),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "n9-html-render-" })),
    Layer.provideMerge(NodeServices.layer),
  );
const layerTest = layerHtmlRender();

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("HtmlRender", () => {
  it.effect("refuses to read an existing local image for a caller without local images", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-html-images-" });
      const png = path.join(directory, "private.png");
      yield* fileSystem.writeFile(png, PNG_BYTES);

      const image = `<img src="${png}">`;
      const error = yield* htmlRender.prepare(image, false).pipe(Effect.flip);
      expect(error._tag, image).toBe("HtmlRenderLocalImagesDeniedError");
      // A path in text is only shown, also after an attribute value that looks like a tag.
      const text = `<p title="<head>">"${png}"</p>`;
      for (const localImages of [false, true]) {
        expect(yield* htmlRender.prepare(text, localImages)).toContain(text);
      }
      yield* htmlRender.prepare(`<div title="Saved to '/n9-missing/a.png'"></div>`, false);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("inlines local images by absolute path and leaves URLs and relative paths alone", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-html-images-" });
      const png = path.join(directory, "shot.png");
      const ampersandPng = path.join(directory, "a&b.png");
      const copyPng = path.join(directory, "a&copy.png");
      const literalEntityPng = path.join(directory, "a&amp;b.png");
      const svg = path.join(directory, "logo.svg");
      const encodedPng = path.join(directory, "sh%6Ft.png");
      const literalPercent = path.join(directory, "100%25.png");
      const ampersandPngBytes = new Uint8Array([...PNG_BYTES, 0x01]);
      const commented = `<!-- 📸\r\n<img src="/n9-missing/shot.png"> -->`;
      const quotedInText = `<p>Saved as "${png}"; delete '/n9-missing/old.png' first.</p>`;
      const quotedInAttr = `<div title="Saved as '${png}' or url(/n9-missing/old.png)" alt="/n9-missing/whole.png">Done</div>`;
      yield* fileSystem.writeFile(png, PNG_BYTES);
      yield* fileSystem.writeFile(ampersandPng, ampersandPngBytes);
      yield* fileSystem.writeFile(copyPng, PNG_BYTES);
      yield* fileSystem.writeFile(literalEntityPng, PNG_BYTES);
      yield* fileSystem.writeFile(literalPercent, PNG_BYTES);
      yield* fileSystem.writeFileString(svg, "<svg/>");
      const kept = [
        "https://example.com/a.png",
        "//cdn.example.com/b.png",
        "./c.png",
        "data:image/png;base64,AAAA",
      ];

      const prepared = yield* htmlRender.prepare(
        [
          "<!doctype html><html><head><title>Shots</title></head><body>",
          `${commented}<img src="${path.join(directory, "sh&#111;t.png")}"><img src="${encodedPng}"><img src="${svg}#svgView(viewBox(0,0,64,64))"><div style="background:url(${svg})"></div><div style="background:url(${svg}#mark)"></div>`,
          `<img src="${literalEntityPng}"><div style="background:url(${literalEntityPng})"></div>`,
          `<img alt="literal ampersand" src="${path.join(directory, "a&amp;copy.png")}">`,
          `<style>.shot{background:url(${literalEntityPng})}</style>`,
          `${quotedInText}${quotedInAttr}<style data-base=/assets/>.hero{background:url(${png})}</style>`,
          `<textarea title="Saved to '/n9-missing/attr.png'" style="background:url(${png})">Notes</textarea>`,
          `<svg xmlns="http://www.w3.org/2000/svg"><title/></svg><img alt="after svg" src="${png}">`,
          `<!--><img src="${png}"><!-- note --!><img src="${png}">`,
          `<script>const marker = '<!--'; const shots = ['${png}', \`${svg}\`, '${literalPercent}', '${literalEntityPng}'];</script>`,
          ...kept.map((src) => `<img src="${src}">`),
          "</body></html>",
        ].join(""),
        true,
      );

      const pngUri = `data:image/png;base64,${Base64.encode(PNG_BYTES)}`;
      const ampersandPngUri = `data:image/png;base64,${Base64.encode(ampersandPngBytes)}`;
      const svgUri = `data:image/svg+xml;base64,${Base64.encode("<svg/>")}`;
      expect(prepared).toContain(`${commented}<img src="${pngUri}"><img src="${pngUri}">`);
      expect(prepared).toContain(`<img src="${ampersandPngUri}">`);
      expect(prepared).toContain(`<img alt="literal ampersand" src="${pngUri}">`);
      expect(prepared).toContain(`<img src="${svgUri}#svgView(viewBox(0,0,64,64))">`);
      expect(prepared).toContain(`<!--><img src="${pngUri}"><!-- note --!><img src="${pngUri}">`);
      expect(prepared).toContain(`url(${svgUri})`);
      expect(prepared).toContain(`url(${svgUri}#mark)`);
      expect(prepared).toContain(`<div style="background:url(${ampersandPngUri})"></div>`);
      expect(prepared).toContain(`<style>.shot{background:url(${pngUri})}</style>`);
      expect(prepared).toContain(
        `${quotedInText}${quotedInAttr}<style data-base=/assets/>.hero{background:url(${pngUri})}</style>`,
      );
      expect(prepared).toContain(`['${pngUri}', \`${svgUri}\`, '${pngUri}', '${pngUri}']`);
      expect(prepared).toContain(
        `<textarea title="Saved to '/n9-missing/attr.png'" style="background:url(${pngUri})">Notes</textarea>`,
      );
      expect(prepared).toContain(`<img alt="after svg" src="${pngUri}">`);
      expect(prepared.replace(quotedInText, "").replace(quotedInAttr, "")).not.toContain(directory);
      for (const src of kept) expect(prepared).toContain(`<img src="${src}">`);
      expect(prepared.indexOf("<head>")).toBeLessThan(prepared.indexOf('<style id="n9-theme">'));
      expect(prepared.indexOf('<style id="n9-theme">')).toBeLessThan(prepared.indexOf("<title>"));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "ignores local paths hidden inside tag attributes and re-checks authorized paths before reading",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const htmlRender = yield* HtmlRender.HtmlRender;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-html-attrs-" });
        const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-html-outside-" });
        const png = path.join(directory, "shot.png");
        const secret = path.join(outside, "secret.png");
        yield* fileSystem.writeFile(png, PNG_BYTES);
        yield* fileSystem.writeFile(secret, PNG_BYTES);

        const html = `<!doctype html><div title="<head><img src='${secret}'>">`;
        const prepared = yield* htmlRender.prepare(html, true);
        expect(prepared).not.toContain("data:image/png");
        expect(prepared.endsWith(html.slice(html.indexOf("<div")))).toBe(true);

        const denied = yield* htmlRender
          .prepare(`<img src="${png}">`, true, () => false)
          .pipe(Effect.flip);
        expect(denied).toBeInstanceOf(HtmlRender.HtmlRenderLocalImagesDeniedError);
        const realPng = yield* fileSystem.realPath(png);
        const allowed = yield* htmlRender.prepare(
          `<img src="${png}">`,
          true,
          (real) => real === realPng,
        );
        expect(allowed).toContain("data:image/png;base64,");

        const page = path.join(directory, "attr.html");
        yield* fileSystem.writeFileString(page, html);
        const pushed = yield* htmlRender.publish({
          localImages: true,
          threadId: ThreadId.make("thread-html-attr-guard"),
          path: page,
          title: "X",
          height: 200,
        });
        const stored = yield* fileSystem.readFileString(
          resolveAttachmentPathById({
            attachmentsDir: config.attachmentsDir,
            attachmentId: pushed.attachmentId,
          }) ?? "",
        );
        expect(stored).toContain(`title="<head><img src='${secret}'>"`);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects viewport height units, which make the fitted frame grow without end", () =>
    Effect.gen(function* () {
      const htmlRender = yield* HtmlRender.HtmlRender;
      for (const page of [
        "<style>main{min-height:100vh}</style>",
        "<style media=screen>main{height: calc(100dvh - 2rem)}",
        '<style media="(width > 400px)">main{height:100vh}</style>',
        "<div style='top:.5svh'></div>",
        "<div style=height:100vh></div>",
        "<style>main{min-height:100vmax}</style>",
        "<div style='height:calc(100dvmax - 1rem)'></div>",
        "<style>main{block-size:100vb}</style>",
        "<div style='margin-top:-50vh'></div>",
        "<style-guide style='height:100vh'><p>hi</p></style-guide>",
        "<script>box.innerHTML = \"<div style='height:100vh'></div>\";</script>",
        '<script type="text/plain" style="display:block;height:100vh">example</script>',
        `<div title=it's style="height:100vh">hi</div>`,
        '<div data-x=foo="bar style="height:100vh">hi</div>',
        "<main style='min-height:+100vh'></main>",
        "<main style='min-height:1e2vh'></main>",
        "<style>main{min-height:1e+2vh}</style>",
        '<style>p::after{content:"\\\\"}main{height:100vh}</style>',
        "<style>/* don't */main{height:100vh}/* it's */</style>",
        "<style>main{height:/* full */100vh}</style>",
        "<style>p{font:14px/3vh sans-serif}</style>",
        `<main style="height:/* full */100vh">x</main>`,
        "<style>main{background:url(https://example.com/*);height:100vh}</style>",
        "<style>.x\\'y{height:100vh;--label:'ok'}</style>",
        `<main style="--a:&quot;'&quot;;height:100vh;--b:&quot;'&quot;">x</main>`,
        `<script>document.write("<style>" + 'main{height:100vh}' + "</style>");</script>`,
      ]) {
        const error = yield* htmlRender.prepare(page, true).pipe(Effect.flip);
        expect(error).toBeInstanceOf(HtmlRender.HtmlRenderViewportHeightError);
      }
      yield* htmlRender.prepare(
        '<style>main{width:100vw;height:320px}</style><img src="data:image/png;base64,AB1vh+2vh/3vhC"><div style="background:url(&quot;data:image/png;base64,AB1vh+2vh/3vhC&quot;)"></div>',
        true,
      );
      yield* htmlRender.prepare(
        '<style>.h-100vmax,.min-h-100vb,.h\\+100vh,.h\\/100vh{height:200px}</style><main class="h-100vmax">hi</main>',
        true,
      );
      yield* htmlRender.prepare(
        "<p>Avoid 100vh here.</p><!-- <div style=\"height:100vh\"></div> --><script>const unit = '100vh';</script>",
        true,
      );
      yield* htmlRender.prepare(
        "<!doctype html><html><body><style-guide><p>Avoid 100vh here.</p></style-guide></body></html>",
        true,
      );
      yield* htmlRender.prepare(
        "<style-guide title=\"Example style='height:100vh'\">ok</style-guide>",
        true,
      );
      yield* htmlRender.prepare(
        "<script>const markup = '<!-- <div style=\"height:100vh\"></div> -->';</script>",
        true,
      );
      yield* htmlRender.prepare(`<style>${"1".repeat(200_000)}vx</style>`, true);
      yield* htmlRender.prepare(
        `<style>p::after{content:"\\"100vh\\""}</style><p>Unit: </p>`,
        true,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lists every local image it cannot read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-html-images-" });
      const folder = path.join(directory, "folder.png");
      yield* fileSystem.makeDirectory(folder);
      const missing = path.join(directory, "missing.jpg");
      const missingSvg = path.join(directory, "missing.svg");
      const secret = path.join(directory, "secret.png");
      yield* fileSystem.writeFileString(secret, "API_KEY=abc123");
      const report = path.join(directory, "report.svg");
      yield* fileSystem.writeFileString(report, "<!doctype html><body><svg></svg>API_KEY=abc123");
      const config = path.join(directory, "config.svg");
      yield* fileSystem.writeFileString(
        config,
        '<!DOCTYPE config [<!ENTITY a "a"><!ENTITY b "]><svg/>">]><config>API_KEY=abc123</config>',
      );
      const stalling = path.join(directory, "stalling.svg");
      yield* fileSystem.writeFileString(stalling, `${"<?p?>".repeat(40)}<config><svg/></config>`);
      const unclosed = path.join(directory, "unclosed.svg");
      yield* fileSystem.writeFileString(unclosed, '<!DOCTYPE svg [<!ENTITY a "x><svg/>');
      const upper = path.join(directory, "upper.svg");
      yield* fileSystem.writeFileString(upper, "<SVG/>API_KEY=abc123");
      const longer = path.join(directory, "longer.svg");
      yield* fileSystem.writeFileString(longer, "<svg\u00e9/>API_KEY=abc123");

      const error = yield* htmlRender
        .prepare(
          `<img title="<!--" src="${missing}"><img src="${missingSvg}#svgView(viewBox(0,0,64,64))"><img src='${folder}'><img src="C:\\nope\\shot.webp"><img src="${secret}"><img src="${report}"><img src="${config}"><img src="${stalling}"><img src="${unclosed}"><img src="${upper}"><img src="${longer}"><img src="/%2Fattacker/share/shot.png">`,
          true,
        )
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(HtmlRender.HtmlRenderImagesNotFoundError);
      expect(error._tag === "HtmlRenderImagesNotFoundError" && error.paths).toEqual([
        missing,
        missingSvg,
        folder,
        "C:\\nope\\shot.webp",
        secret,
        report,
        config,
        stalling,
        unclosed,
        upper,
        longer,
        "/%2Fattacker/share/shot.png",
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("publishes the prepared page as an html thread attachment", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const threadId = ThreadId.make("thread-html-render");
      const session = {
        environmentId: EnvironmentId.make("html-render-environment"),
        threadId,
        providerSessionId: "first-credential",
        providerInstanceId: ProviderInstanceId.make("claude"),
        endpoint: "http://localhost:8311/mcp",
        authorizationHeader: "Bearer first-token",
        browserToolsAvailable: false,
      };
      yield* mcpSessions.set(session);

      const reference = yield* htmlRender.publish({
        localImages: true,
        threadId,
        html: `<p>Quarterly revenue</p>${" ".repeat(8_000)}`,
        title: "  Revenue  ",
        height: 9_000,
      });

      expect(reference).toEqual({
        attachmentId: expect.any(String),
        title: "Revenue",
        height: 2_000,
      });
      const stored = resolveAttachmentPathById({
        attachmentsDir: config.attachmentsDir,
        attachmentId: reference.attachmentId,
      });
      expect(stored?.endsWith(".html")).toBe(true);
      const html = yield* fileSystem.readFileString(stored ?? "");
      expect(html).toContain('<style id="n9-theme">');
      expect(html).toContain("<p>Quarterly revenue</p>");
      // Antigravity reports the call without its result, so the thread's
      // provider session keeps the page for one call with these arguments.
      const page = {
        html: `<p>Quarterly revenue</p>${" ".repeat(8_000)}`,
        title: "  Revenue  ",
        height: 9_000,
      };
      expect(
        yield* mcpSessions.takeHtmlRender(threadId, {
          ...page,
          html: page.html.replace("revenue", "expense"),
        }),
      ).toBe(undefined);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(reference);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
      const reused = yield* htmlRender.publish({ localImages: true, threadId, ...page });
      yield* mcpSessions.set({ ...session, browserToolsAvailable: true });
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(reused);
      const first = yield* htmlRender.publish({ localImages: true, threadId, ...page });
      const second = yield* htmlRender.publish({ localImages: true, threadId, ...page });
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(first);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(second);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);

      yield* htmlRender.publish({ localImages: true, threadId, ...page });
      yield* mcpSessions.set({
        ...session,
        providerSessionId: "replacement-credential",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        authorizationHeader: "Bearer replacement-token",
      });
      const replacement = yield* htmlRender.publish({ localImages: true, threadId, ...page });
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(replacement);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
      // Clearing the thread's MCP session drops the pages it kept.
      yield* htmlRender.publish({ localImages: true, threadId, ...page });
      yield* mcpSessions.clear(threadId);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("publishes a page from an .html file as a snapshot that path calls recover", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const threadId = ThreadId.make("thread-html-path");
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-html-page-" });
      const file = path.join(directory, "report.html");
      yield* fileSystem.writeFileString(file, "<!doctype html><p>First draft</p>");
      const page = { path: file, title: "Report", height: 300 };

      const first = yield* htmlRender.publish({ localImages: true, threadId, ...page });
      yield* fileSystem.writeFileString(file, "<!doctype html><p>Second draft</p>");
      const second = yield* htmlRender.publish({ localImages: true, threadId, ...page });
      const inline = { html: "<!doctype html><p>First draft</p>", title: "Report", height: 300 };
      const inlineReference = yield* htmlRender.publish({ localImages: true, threadId, ...inline });

      const stored = yield* fileSystem.readFileString(
        resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: first.attachmentId,
        }) ?? "",
      );
      expect(stored).toContain("<p>First draft</p>");
      expect(yield* mcpSessions.takeHtmlRender(threadId, { ...page, path: `${file}x` })).toBe(
        undefined,
      );
      for (const html of [inline.html, false]) {
        expect(yield* mcpSessions.takeHtmlRender(threadId, { ...page, html })).toBe(undefined);
      }
      expect(yield* mcpSessions.takeHtmlRender(threadId, { ...inline, path: null })).toEqual(
        inlineReference,
      );
      expect(yield* mcpSessions.takeHtmlRender(threadId, { ...page, html: null })).toEqual(first);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(second);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses anything but a regular, singly linked .html file of at most 25 MiB", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const threadId = ThreadId.make("thread-html-path-guard");
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-html-page-" });
      const secret = path.join(directory, "id_rsa");
      yield* fileSystem.writeFileString(secret, "PRIVATE KEY");
      const page = path.join(directory, "page.html");
      yield* fileSystem.writeFileString(page, "<!doctype html><p>linked</p>");
      const hardLinked = path.join(directory, "linked.html");
      yield* fileSystem.link(page, hardLinked);
      // `mv .env renamed.html` keeps one link and an .html name; only its bytes give it away.
      const renamed = path.join(directory, "renamed.html");
      yield* fileSystem.writeFileString(renamed, "API_KEY=abc123\n");
      const folder = path.join(directory, "folder.html");
      yield* fileSystem.makeDirectory(folder);
      const internal = path.join(config.secretsDir, "page.html");
      yield* fileSystem.makeDirectory(config.secretsDir, { recursive: true });
      yield* fileSystem.writeFileString(internal, "<!doctype html><p>internal</p>");

      for (const file of [
        "page.html",
        "//attacker/share/page.html",
        path.join(directory, "missing.html"),
        secret,
        hardLinked,
        renamed,
        folder,
        internal,
      ]) {
        const error = yield* htmlRender
          .publish({ localImages: true, threadId, path: file, title: "X", height: 200 })
          .pipe(Effect.flip);
        expect(error, file).toBeInstanceOf(HtmlRender.HtmlRenderFileError);
      }
      const huge = path.join(directory, "huge.html");
      yield* fileSystem.writeFileString(huge, "");
      yield* fileSystem.truncate(huge, 25 * 1024 * 1024 + 1);
      const tooLarge = yield* htmlRender
        .publish({ localImages: true, threadId, path: huge, title: "X", height: 200 })
        .pipe(Effect.flip);
      expect(tooLarge).toBeInstanceOf(HtmlRender.HtmlRenderFileTooLargeError);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)("refuses an .html symlink to another file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-html-page-" });
      const secret = path.join(directory, "id_rsa");
      yield* fileSystem.writeFileString(secret, "PRIVATE KEY");
      const symlinked = path.join(directory, "symlinked.html");
      yield* fileSystem.symlink(secret, symlinked);

      const error = yield* htmlRender
        .publish({
          localImages: true,
          threadId: ThreadId.make("thread-html-path-link"),
          path: symlinked,
          title: "X",
          height: 200,
        })
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(HtmlRender.HtmlRenderFileError);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("keeps every local file but the page itself out of the browser", (ctx) =>
    Effect.gen(function* () {
      const executable = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const htmlRender = yield* HtmlRender.HtmlRender;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-html-files-" });
        const secret = path.join(directory, "secret.js");
        yield* fileSystem.writeFileString(secret, 'window.secret = "abc123";');
        const secretUrl = NodeURL.pathToFileURL(secret).href;

        const preview = yield* htmlRender.preview({
          localImages: true,
          html: [
            `<script src="${secretUrl}"></script>`,
            `<iframe src="${secretUrl}" onload="console.log('frame loaded')"></iframe>`,
            '<script>addEventListener("load", () => console.log("secret:", window.secret ?? "none"));</script>',
          ].join(""),
        });

        const texts = preview.consoleMessages.map((message) => message.text);
        expect(texts).toContain("secret: none");
        expect(texts.join(" ")).not.toContain("abc123");
      }).pipe(Effect.scoped, Effect.provide(layerHtmlRender(executable)));
    }),
  );

  it.live("keeps the page off this machine's local network", (ctx) =>
    Effect.gen(function* () {
      const executable = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      const requests: Array<string> = [];
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const listening = NodeHttp.createServer((request, response) => {
            requests.push(`${request.url} ${request.headers["sec-purpose"] ?? ""}`);
            response.end("<p>LOCAL</p>");
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) =>
          Effect.callback<void>((resume) => {
            listening.close(() => resume(Effect.void));
          }),
      );
      const datagrams: Array<string> = [];
      const udp = yield* Effect.acquireRelease(
        Effect.callback<NodeDgram.Socket>((resume) => {
          const socket = NodeDgram.createSocket("udp4");
          socket.on("message", (message) => datagrams.push(message.toString("hex")));
          socket.bind(0, "127.0.0.1", () => resume(Effect.succeed(socket)));
        }),
        (socket) =>
          Effect.callback<void>((resume) => {
            socket.close(() => resume(Effect.void));
          }),
      );
      const address = server.address();
      const origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      const stun = `stun:127.0.0.1:${udp.address().port}`;
      yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        yield* htmlRender.preview({
          localImages: true,
          html: [
            `<img src="${origin}/x.png"><iframe src="${origin}/"></iframe>`,
            `<script type="speculationrules">{"prefetch":[{"source":"list","urls":["${origin}/prefetch"]}]}</script>`,
            `<script>fetch("${origin}/").catch(() => {}); new WebSocket("ws${origin.slice(4)}/socket");`,
            `try { const peer = new RTCPeerConnection({ iceServers: [{ urls: "${stun}" }] });`,
            `peer.createDataChannel("x"); peer.createOffer().then((offer) => peer.setLocalDescription(offer));`,
            `} catch {}`,
            `window.open("${origin}/popup"); location.href = "${origin}/navigate";</script>`,
          ].join(""),
        });
      }).pipe(Effect.provide(layerHtmlRender(executable)));
      expect(requests).toEqual([]);
      expect(datagrams).toEqual([]);
    }),
  );

  it.effect(
    "authorizes local image paths before stat and authorizes page paths before opening",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const htmlRender = yield* HtmlRender.HtmlRender;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-html-r7-" });
        const folder = path.join(directory, "folder.png");
        yield* fileSystem.makeDirectory(folder);
        const missing = path.join(directory, "missing.png");
        const seen: Array<string> = [];
        const deniedFolder = yield* htmlRender
          .prepare(`<img src="${folder}">`, true, (candidate) => {
            seen.push(candidate);
            return false;
          })
          .pipe(Effect.flip);
        expect(deniedFolder).toBeInstanceOf(HtmlRender.HtmlRenderLocalImagesDeniedError);
        expect(seen.length).toBeGreaterThan(0);
        const deniedMissing = yield* htmlRender
          .prepare(`<img src="${missing}">`, true, () => false)
          .pipe(Effect.flip);
        expect(deniedMissing).toBeInstanceOf(HtmlRender.HtmlRenderLocalImagesDeniedError);
        const page = path.join(directory, "page.html");
        yield* fileSystem.writeFileString(page, "<!doctype html><p>Secret</p>");
        const pageSeen: Array<string> = [];
        const deniedPage = yield* htmlRender
          .publish({
            localImages: true,
            threadId: ThreadId.make("thread-html-r7-denied"),
            path: page,
            title: "X",
            height: 200,
            authorizeLocalImagePath: (candidate) => {
              pageSeen.push(candidate);
              return false;
            },
          })
          .pipe(Effect.flip);
        expect(deniedPage).toBeInstanceOf(HtmlRender.HtmlRenderLocalImagesDeniedError);
        const realPage = yield* fileSystem.realPath(page);
        expect(pageSeen).toEqual([realPage]);
        const previewDenied = yield* htmlRender
          .preview({
            localImages: true,
            path: page,
            authorizeLocalImagePath: () => false,
          })
          .pipe(Effect.flip);
        expect(previewDenied).toBeInstanceOf(HtmlRender.HtmlRenderLocalImagesDeniedError);
        const allowed = yield* htmlRender.publish({
          localImages: true,
          threadId: ThreadId.make("thread-html-r7-allowed"),
          path: page,
          title: "X",
          height: 200,
          authorizeLocalImagePath: (candidate) => candidate === realPage,
        });
        expect(allowed.attachmentId).toBeTruthy();
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "inlines percent-encoded image paths under an allowed root with spaces and still denies missing unauthorized paths",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const htmlRender = yield* HtmlRender.HtmlRender;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-html-r8-" });
        const root = path.join(directory, "My Projects");
        yield* fileSystem.makeDirectory(root);
        const png = path.join(root, "pic.png");
        yield* fileSystem.writeFile(png, PNG_BYTES);
        const realPng = path.join(yield* fileSystem.realPath(root), "pic.png");
        const encoded = path.join(root, "pic.png").replaceAll(" ", "%20");
        const seen: Array<string> = [];
        const prepared = yield* htmlRender.prepare(`<img src="${encoded}">`, true, (candidate) => {
          seen.push(candidate);
          return candidate === realPng;
        });
        expect(prepared).toContain("data:image/png;base64,");
        expect(seen.some((candidate) => candidate.includes("My%20Projects"))).toBe(true);
        expect(seen).toContain(realPng);

        const missing = path.join(root, "missing.png").replaceAll(" ", "%20");
        const denied = yield* htmlRender
          .prepare(`<img src="${missing}">`, true, () => false)
          .pipe(Effect.flip);
        expect(denied).toBeInstanceOf(HtmlRender.HtmlRenderLocalImagesDeniedError);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("denies network and UNC image candidates without touching the filesystem", () =>
    Effect.gen(function* () {
      const htmlRender = yield* HtmlRender.HtmlRender;
      const realpathNative = vi.spyOn(NodeFS.realpathSync, "native");
      try {
        const mixed = yield* htmlRender
          .prepare('<img src="/\\attacker/share/a.png">', true, () => true)
          .pipe(Effect.flip);
        expect(mixed).toBeInstanceOf(HtmlRender.HtmlRenderLocalImagesDeniedError);
        expect(realpathNative).not.toHaveBeenCalled();
      } finally {
        realpathNative.mockRestore();
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "refuses in-root symlinks to UNC shares for images and pages without native realpath",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const htmlRender = yield* HtmlRender.HtmlRender;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-html-r9-" });
        const root = path.join(directory, "root");
        yield* fileSystem.makeDirectory(root);
        const forwardImage = path.join(root, "forward.png");
        const backslashImage = path.join(root, "backslash.png");
        const forwardPage = path.join(root, "forward.html");
        const backslashPage = path.join(root, "backslash.html");
        yield* fileSystem.symlink("//attacker/share/leak.png", forwardImage);
        yield* fileSystem.symlink("\\\\attacker\\share\\leak.png", backslashImage);
        yield* fileSystem.symlink("//attacker/share/page.html", forwardPage);
        yield* fileSystem.symlink("\\\\attacker\\share\\page.html", backslashPage);
        const realpathNative = vi.spyOn(NodeFS.realpathSync, "native");
        try {
          for (const link of [forwardImage, backslashImage]) {
            const error = yield* htmlRender
              .prepare(`<img src="${link}">`, true, () => true)
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(HtmlRender.HtmlRenderLocalImagesDeniedError);
          }
          for (const link of [forwardPage, backslashPage]) {
            const error = yield* htmlRender
              .publish({
                localImages: true,
                threadId: ThreadId.make("thread-html-r9-unc"),
                path: link,
                title: "X",
                height: 200,
              })
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(HtmlRender.HtmlRenderFileError);
          }
          expect(realpathNative).not.toHaveBeenCalled();
        } finally {
          realpathNative.mockRestore();
        }
      }).pipe(Effect.provide(layerTest)),
  );
});
