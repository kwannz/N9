import { assert, describe, it } from "@effect/vitest";
import * as NodeEvents from "node:events";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { WEB_LINK_OPEN_CHANNEL } from "../ipc/channels.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";

const makeWindow = (
  options: { readonly navigateOnLoad?: boolean; readonly isDevelopment?: boolean } = {},
) => {
  const sent: Array<string> = [];
  const loaded: Array<string> = [];
  const revealed: Array<unknown> = [];
  const open = () => {
    const webContents = Object.assign(new NodeEvents.EventEmitter(), {
      isDestroyed: () => false,
      send: (channel: string, url: string) => {
        if (channel === WEB_LINK_OPEN_CHANNEL) sent.push(url);
      },
    });
    return {
      webContents,
      loadURL: (url: string) => {
        loaded.push(url);
        if (options.navigateOnLoad === true) {
          webContents.emit("did-start-navigation", {
            isMainFrame: true,
            isSameDocument: false,
          });
        }
        return Promise.resolve();
      },
    } as unknown as Electron.BrowserWindow;
  };
  let window = Option.some(open());
  const reload = () => {
    if (Option.isSome(window)) {
      window.value.webContents.emit("did-start-navigation", {
        isMainFrame: true,
        isSameDocument: false,
      });
    }
  };
  const close = () => {
    const closed = window;
    window = Option.none();
    if (Option.isSome(closed)) closed.value.webContents.emit("destroyed");
  };
  const reopen = () => {
    window = Option.some(open());
  };
  const layer = DesktopWebLinks.layer.pipe(
    Layer.provide(
      Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        isDevelopment: options.isDevelopment ?? true,
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
    ),
    Layer.provide(
      Layer.succeed(DesktopWindow.DesktopWindow, {
        activate: Effect.sync(() => void revealed.push(window)),
      } as unknown as DesktopWindow.DesktopWindow["Service"]),
    ),
    Layer.provide(
      Layer.succeed(
        ElectronWindow.ElectronWindow,
        ElectronWindow.ElectronWindow.of({
          main: Effect.sync(() => window),
          currentMainOrFirst: Effect.sync(() => window),
          reveal: (target: Electron.BrowserWindow) => Effect.sync(() => void revealed.push(target)),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
      ),
    ),
  );
  return { sent, loaded, revealed, layer, reload, close, reopen };
};

describe("DesktopWebLinks", () => {
  it.effect("holds links until the renderer listens, then delivers them in order", () => {
    const { sent, revealed, layer } = makeWindow();
    return Effect.gen(function* () {
      const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
      yield* webLinks.receive("https://example.com/first");
      yield* webLinks.receive("https://example.com/second");
      assert.deepStrictEqual(sent, []);

      yield* webLinks.setRendererReady(true);
      assert.deepStrictEqual(sent, ["https://example.com/first", "https://example.com/second"]);
      assert.strictEqual(revealed.length, 1);

      yield* webLinks.receive("https://example.com/third");
      assert.deepStrictEqual(sent.at(-1), "https://example.com/third");

      yield* webLinks.setRendererReady(false);
      yield* webLinks.receive("https://example.com/fourth");
      assert.strictEqual(sent.length, 3);
      assert.strictEqual(revealed.length, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks for a window when a link arrives after the main window closed", () => {
    const { sent, revealed, layer, close, reopen } = makeWindow();
    return Effect.gen(function* () {
      const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
      close();
      yield* webLinks.receive("https://example.com/at-launch");
      assert.strictEqual(revealed.length, 0);

      reopen();
      yield* webLinks.setRendererReady(true);
      assert.deepStrictEqual(sent, ["https://example.com/at-launch"]);
      assert.strictEqual(revealed.length, 1);

      close();
      yield* webLinks.receive("https://example.com/after-close");
      assert.deepStrictEqual(sent, ["https://example.com/at-launch"]);
      assert.strictEqual(revealed.length, 2);

      reopen();
      yield* webLinks.setRendererReady(true);
      assert.deepStrictEqual(sent, [
        "https://example.com/at-launch",
        "https://example.com/after-close",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "navigates a provider-auth return link in the main window after the renderer listens",
    () => {
      const { sent, loaded, revealed, layer } = makeWindow();
      return Effect.gen(function* () {
        const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
        const destination = "n9code-dev://app/settings/providers?instanceId=work";
        yield* webLinks.receive(`${destination}&code=never-forward`);
        assert.deepStrictEqual(loaded, []);
        assert.deepStrictEqual(sent, []);

        yield* webLinks.setRendererReady(true);
        assert.deepStrictEqual(loaded, [destination]);
        assert.deepStrictEqual(sent, []);
        assert.strictEqual(revealed.length, 1);

        yield* webLinks.setRendererReady(true);
        assert.deepStrictEqual(loaded, [destination]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "asks for a window when a provider-auth return link arrives after the main window closed",
    () => {
      const { loaded, revealed, layer, close, reopen } = makeWindow();
      return Effect.gen(function* () {
        const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
        const destination = "n9code-dev://app/welcome#agents:machine-one";
        yield* webLinks.setRendererReady(true);
        close();
        yield* webLinks.receive(destination, "main-window");
        assert.deepStrictEqual(loaded, []);
        assert.strictEqual(revealed.length, 1);

        reopen();
        yield* webLinks.setRendererReady(true);
        assert.deepStrictEqual(loaded, [destination]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("queues a provider-auth return until a window exists and the renderer listens", () => {
    const { loaded, revealed, layer, close, reopen } = makeWindow();
    return Effect.gen(function* () {
      const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
      const destination = "n9code-dev://app/welcome#agents:machine-one";
      close();
      yield* webLinks.receive(destination);
      assert.deepStrictEqual(loaded, []);
      assert.strictEqual(revealed.length, 0);

      reopen();
      yield* webLinks.setRendererReady(true);
      assert.deepStrictEqual(loaded, [destination]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "requeues links behind a main-window navigation until the next renderer listens",
    () => {
      const { sent, loaded, revealed, layer } = makeWindow({ navigateOnLoad: true });
      return Effect.gen(function* () {
        const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
        const destination = "n9code-dev://app/settings/providers?instanceId=work";
        yield* webLinks.receive(`${destination}&code=never-forward`);
        yield* webLinks.receive("https://example.com/after");
        yield* webLinks.setRendererReady(true);
        assert.deepStrictEqual(loaded, [destination]);
        assert.deepStrictEqual(sent, []);
        assert.strictEqual(revealed.length, 1);

        yield* webLinks.setRendererReady(true);
        assert.deepStrictEqual(sent, ["https://example.com/after"]);
        assert.deepStrictEqual(loaded, [destination]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("caps the pending link queue to the latest entries", () => {
    const { sent, layer } = makeWindow();
    return Effect.gen(function* () {
      const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
      for (let index = 0; index < 70; index += 1) {
        yield* webLinks.receive(`https://example.com/${index}`);
      }
      yield* webLinks.setRendererReady(true);
      assert.strictEqual(sent.length, 64);
      assert.strictEqual(sent[0], "https://example.com/6");
      assert.strictEqual(sent.at(-1), "https://example.com/69");
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not classify a mismatched desktop scheme as a provider-auth navigation", () => {
    const { sent, loaded, layer } = makeWindow({ isDevelopment: false });
    return Effect.gen(function* () {
      const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
      yield* webLinks.receive("n9code-dev://app/welcome#agents:machine-one");
      yield* webLinks.setRendererReady(true);
      assert.deepStrictEqual(loaded, []);
      assert.deepStrictEqual(sent, ["n9code-dev://app/welcome#agents:machine-one"]);
    }).pipe(Effect.provide(layer));
  });
});
