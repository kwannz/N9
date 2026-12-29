import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { providerAuthReturnUrl } from "@n9tools/shared/providerAuthReturnUrl";
import { WEB_LINK_OPEN_CHANNEL } from "../ipc/channels.ts";

export const isWebLink = (value: string) => {
  if (!URL.canParse(value)) return false;
  const { protocol } = new URL(value);
  return protocol === "http:" || protocol === "https:";
};

export const isWebPageFile = (path: string) => /\.x?html?$/i.test(path);

type DesktopLinkDestination = "renderer" | "main-window";

const MAX_PENDING_LINKS = 64;

const providerAuthAppDestination = (
  url: string,
  isDevelopment: boolean | undefined,
): string | undefined => {
  const destination = providerAuthReturnUrl(url);
  if (destination === undefined) return undefined;
  const parsed = URL.parse(destination);
  if (parsed === null || parsed.host !== "app") return undefined;
  if (isDevelopment === undefined) {
    return parsed.protocol === "n9code:" || parsed.protocol === "n9code-dev:"
      ? destination
      : undefined;
  }
  return parsed.protocol === (isDevelopment ? "n9code-dev:" : "n9code:") ? destination : undefined;
};

export class DesktopWebLinks extends Context.Service<
  DesktopWebLinks,
  {
    readonly receive: (url: string, destination?: DesktopLinkDestination) => Effect.Effect<void>;
    readonly setRendererReady: (ready: boolean) => Effect.Effect<void>;
    readonly activateMain?: Effect.Effect<void>;
  }
>()("@n9tools/desktop/app/DesktopWebLinks") {}

const make = Effect.gen(function* () {
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const environment = yield* Effect.serviceOption(DesktopEnvironment.DesktopEnvironment);
  const isDevelopment = Option.isSome(environment) ? environment.value.isDevelopment : undefined;
  const pending: Array<{ readonly url: string; readonly destination: DesktopLinkDestination }> = [];
  let listening: Electron.WebContents | null = null;
  let detachListening: (() => void) | null = null;
  let rendererHasListened = false;

  const stopListening = () => {
    detachListening?.();
    detachListening = null;
    listening = null;
  };

  const flush = Effect.gen(function* () {
    if (listening === null || pending.length === 0) return;
    const window = yield* electronWindow.currentMainOrFirst;
    if (Option.isNone(window) || window.value.webContents !== listening) return;
    if (listening.isDestroyed()) {
      stopListening();
      return;
    }
    const entries = pending.splice(0);
    for (let index = 0; index < entries.length; index += 1) {
      if (listening === null) {
        pending.unshift(...entries.slice(index));
        break;
      }
      const entry = entries[index]!;
      if (entry.destination === "renderer") {
        listening.send(WEB_LINK_OPEN_CHANNEL, entry.url);
        continue;
      }
      const navigationFailure = yield* Effect.promise(() =>
        Promise.resolve()
          .then(() => window.value.loadURL(entry.url))
          .then(
            () => undefined,
            (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
          ),
      );
      if (navigationFailure !== undefined) {
        pending.unshift(...entries.slice(index));
        yield* Effect.logWarning(
          "Could not navigate the main window to a desktop link",
          navigationFailure,
        );
        break;
      }
      pending.unshift(...entries.slice(index + 1));
      break;
    }
    yield* desktopWindow.activate.pipe(Effect.ignore);
  });

  const startListening = Effect.gen(function* () {
    const window = yield* electronWindow.currentMainOrFirst;
    if (Option.isNone(window) || window.value.webContents.isDestroyed()) return;
    const webContents = window.value.webContents;
    if (listening === webContents) return;
    stopListening();
    listening = webContents;
    rendererHasListened = true;
    const onNavigation = (
      event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ) => {
      if (event.isMainFrame && !event.isSameDocument) stopListening();
    };
    webContents.on("did-start-navigation", onNavigation);
    webContents.on("render-process-gone", stopListening);
    webContents.once("destroyed", stopListening);
    detachListening = () => {
      webContents.removeListener("did-start-navigation", onNavigation);
      webContents.removeListener("render-process-gone", stopListening);
      webContents.removeListener("destroyed", stopListening);
    };
  });

  return DesktopWebLinks.of({
    receive: Effect.fn("DesktopWebLinks.receive")(function* (
      url: string,
      destination?: DesktopLinkDestination,
    ) {
      const providerAuthUrl = providerAuthAppDestination(url, isDevelopment);
      const resolvedDestination =
        destination ?? (providerAuthUrl === undefined ? "renderer" : "main-window");
      pending.push({
        url:
          resolvedDestination === "main-window" && providerAuthUrl !== undefined
            ? providerAuthUrl
            : url,
        destination: resolvedDestination,
      });
      if (pending.length > MAX_PENDING_LINKS) {
        pending.splice(0, pending.length - MAX_PENDING_LINKS);
      }
      yield* flush;
      if (!rendererHasListened || Option.isSome(yield* electronWindow.main)) return;
      // macOS fires `activate` only on reopen, not when a link opens the app.
      yield* desktopWindow.activate.pipe(Effect.ignore);
    }),
    setRendererReady: Effect.fn("DesktopWebLinks.setRendererReady")(function (ready) {
      return ready ? startListening : Effect.sync(stopListening);
    }, Effect.andThen(flush)),
    activateMain: desktopWindow.activate.pipe(Effect.ignore),
  });
});

export const layer = Layer.effect(DesktopWebLinks, make);
