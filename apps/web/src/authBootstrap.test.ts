import {
  EnvironmentAuthInvalidError,
  type AuthBrowserSessionResult,
  type AuthCreatePairingCredentialInput,
  type AuthSessionState,
  type DesktopBridge,
} from "@t4tools/contracts";
import { createBrowserHistory } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpClientError, HttpClientRequest } from "effect/http";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { installEnvironmentHttpTest } from "../test/environmentHttpTest";
import { __setPrimaryHttpRunnerForTests } from "./lib/runtime";

type TestWindow = {
  location: URL;
  history: {
    state: unknown;
    replaceState: (_data: unknown, _unused: string, url?: string) => void;
  };
  desktopBridge?: DesktopBridge;
};

const LOOPBACK_AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t4_session",
} as const;

const DESKTOP_AUTH = {
  policy: "desktop-managed-local",
  bootstrapMethods: ["desktop-bootstrap"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t4_session",
} as const;

const SESSION_EXPIRES_AT = DateTime.makeUnsafe("2026-04-05T00:00:00.000Z");
const unauthenticatedSession = (auth: AuthSessionState["auth"]): AuthSessionState => ({
  authenticated: false,
  auth,
});

const authenticatedSession = (auth: AuthSessionState["auth"]): AuthSessionState => ({
  authenticated: true,
  auth,
  sessionMethod: "browser-session-cookie",
  expiresAt: SESSION_EXPIRES_AT,
});

const browserSession = (scopes: AuthBrowserSessionResult["scopes"]): AuthBrowserSessionResult => ({
  authenticated: true,
  scopes,
  sessionMethod: "browser-session-cookie",
  expiresAt: SESSION_EXPIRES_AT,
});

function installTestBrowser(url: string) {
  const testWindow: TestWindow = {
    location: new URL(url),
    history: {
      state: null,
      replaceState: (data, _unused, nextUrl) => {
        testWindow.history.state = data;
        if (nextUrl !== undefined) {
          testWindow.location = new URL(nextUrl, testWindow.location.href);
        }
      },
    },
  };

  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("document", { title: "T4" });

  return testWindow;
}

function sequence<A>(...values: ReadonlyArray<A>) {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)]!;
}

function pairingLocation(input: {
  readonly route: string;
  readonly token: string;
  readonly carrier: "hash" | "query";
}): string {
  const url = new URL(input.route, "http://localhost");
  const tokenParam = new URLSearchParams([["token", input.token]]).toString();
  if (input.carrier === "hash") {
    url.hash = tokenParam;
  } else {
    url.search = tokenParam;
  }
  return url.toString();
}

function createSignal() {
  let resolve = () => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

let disposeHttpTest: (() => Promise<void>) | undefined;

async function installAuthApi(input: {
  readonly session?: () => AuthSessionState;
  readonly browserSession?: (
    credential: string,
  ) => Effect.Effect<AuthBrowserSessionResult, EnvironmentAuthInvalidError>;
  readonly pairingCredential?: (payload: AuthCreatePairingCredentialInput) => Effect.Effect<{
    readonly id: string;
    readonly credential: string;
    readonly label?: string;
    readonly expiresAt: DateTime.Utc;
  }>;
}) {
  const testApi = await installEnvironmentHttpTest({
    ...(input.session ? { session: () => Effect.succeed(input.session!()) } : {}),
    ...(input.browserSession
      ? { browserSession: (payload) => input.browserSession!(payload.credential) }
      : {}),
    ...(input.pairingCredential
      ? { pairingCredential: (payload) => input.pairingCredential!(payload) }
      : {}),
  });
  disposeHttpTest = testApi.dispose;
  return testApi;
}

describe("resolveInitialServerAuthGateState", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    installTestBrowser("http://localhost/");
  });

  afterEach(async () => {
    await disposeHttpTest?.();
    disposeHttpTest = undefined;
    const { __resetServerAuthBootstrapForTests } = await import("./environments/primary");
    __resetServerAuthBootstrapForTests();
    __setPrimaryHttpRunnerForTests();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reuses an in-flight silent bootstrap attempt", async () => {
    const nextSession = sequence(
      unauthenticatedSession(DESKTOP_AUTH),
      authenticatedSession(DESKTOP_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });

    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Windows",
          httpBaseUrl: "http://localhost:3773",
          wsBaseUrl: "ws://localhost:3773",
          bootstrapToken: "desktop-bootstrap-token",
        },
      ],
    } as unknown as DesktopBridge;

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await Promise.all([resolveInitialServerAuthGateState(), resolveInitialServerAuthGateState()]);

    expect(testApi.calls.session).toBe(2);
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
  });

  it("retries the desktop bootstrap while the backend is still unreachable", async () => {
    const nextSession = sequence(
      unauthenticatedSession(DESKTOP_AUTH),
      authenticatedSession(DESKTOP_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });
    // What FetchHttpClient yields when nothing listens on the backend port.
    const connectionRefused = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request: HttpClientRequest.get("http://localhost:3773/api/auth/session"),
        cause: new TypeError("Failed to fetch"),
      }),
    });
    let unreachableAttempts = 1;
    __setPrimaryHttpRunnerForTests((effect) => {
      if (unreachableAttempts > 0) {
        unreachableAttempts -= 1;
        return Promise.reject(connectionRefused);
      }
      return testApi.run(effect);
    });

    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Local",
          httpBaseUrl: "http://localhost:3773",
          wsBaseUrl: "ws://localhost:3773",
          bootstrapToken: "desktop-bootstrap-token",
        },
      ],
    } as unknown as DesktopBridge;

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    await Promise.all([
      expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" }),
      vi.advanceTimersByTimeAsync(1_000),
    ]);
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
  });

  it("takes a pairing token from the location hash and strips it immediately", async () => {
    const testWindow = installTestBrowser("http://localhost/#token=pairing-token");
    const { takePairingTokenFromUrl } = await import("./environments/primary");

    expect(takePairingTokenFromUrl()).toBe("pairing-token");
    expect(testWindow.location.hash).toBe("");
    expect(testWindow.location.searchParams.get("token")).toBeNull();
  });

  it.each([
    { suffix: "#token=stale-token", cached: false },
    { suffix: "#token=stale-token", cached: true },
    { suffix: "?token=stale-token", cached: false },
    { suffix: "?token=stale-token", cached: true },
  ])(
    "keeps an authenticated browser signed in when the URL carries $suffix (cached=$cached)",
    async ({ suffix, cached }) => {
      let scopes: AuthBrowserSessionResult["scopes"] = ["orchestration:read"];
      const testApi = await installAuthApi({
        session: () => ({ ...authenticatedSession(LOOPBACK_AUTH), scopes }),
        browserSession: () =>
          Effect.sync(() => {
            scopes = ["orchestration:read", "orchestration:operate"];
            return browserSession(scopes);
          }),
      });
      const testWindow = installTestBrowser("http://localhost/");
      const {
        peekPairingTokenFromUrl,
        resolveInitialServerAuthGateState,
        submitServerAuthCredential,
        takePairingTokenFromUrl,
      } = await import("./environments/primary");
      const { fetchSessionState } = await import("./environments/primary/auth");

      if (cached) {
        await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
          status: "authenticated",
        });
      }

      testWindow.location = new URL(`http://localhost/pair${suffix}`);
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
        status: "authenticated",
      });
      expect(testApi.calls.browserSession).toEqual([]);
      expect(peekPairingTokenFromUrl()).toBeNull();
      expect(testWindow.location.hash).not.toContain("token=");
      expect(testWindow.location.searchParams.get("token")).toBeNull();

      // An explicit grant replacement still goes through the pairing exchange.
      testWindow.location = new URL("http://localhost/pair#token=replacement-token");
      const token = takePairingTokenFromUrl();
      expect(token).toBe("replacement-token");
      await submitServerAuthCredential(token!);

      expect(testApi.calls.browserSession).toEqual([{ credential: "replacement-token" }]);
      await expect(fetchSessionState()).resolves.toMatchObject({
        authenticated: true,
        scopes: ["orchestration:read", "orchestration:operate"],
      });
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
        status: "authenticated",
      });
    },
  );

  it("keeps the pairing gate open while an explicit replacement credential is rejected", async () => {
    const existingSession = unauthenticatedSession(LOOPBACK_AUTH);
    const exchangeStarted = createSignal();
    const finishExchange = createSignal();
    const testApi = await installAuthApi({
      session: () => existingSession,
      browserSession: () =>
        Effect.gen(function* () {
          exchangeStarted.resolve();
          yield* Effect.promise(() => finishExchange.promise);
          return yield* new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "trace-invalid-replacement",
          });
        }),
    });
    const testWindow = installTestBrowser("http://localhost/");
    const {
      peekPairingTokenFromUrl,
      resolveInitialServerAuthGateState,
      submitServerAuthCredential,
    } = await import("./environments/primary");
    const { fetchSessionState } = await import("./environments/primary/auth");
    const history = createBrowserHistory({
      window: {
        get location() {
          return testWindow.location;
        },
        history: testWindow.history,
        addEventListener() {},
        removeEventListener() {},
      },
    });
    const gateLoads: Array<ReturnType<typeof resolveInitialServerAuthGateState>> = [];
    const unsubscribe = history.subscribe(() => {
      gateLoads.push(resolveInitialServerAuthGateState());
    });
    try {
      testWindow.location = new URL("http://localhost/pair#token=invalid-replacement");
      const requiresAuthWithError = {
        status: "requires-auth",
        auth: LOOPBACK_AUTH,
        errorMessage: "Invalid pairing token. Check the token and try again.",
      };
      const requiresAuth = { status: "requires-auth", auth: LOOPBACK_AUTH };
      const initialGate = resolveInitialServerAuthGateState();

      // Token removal reloads the auth gate synchronously via replaceState; the reload joins the
      // in-flight bootstrap instead of exchanging the credential twice.
      const pairingHistoryState = history.location.state;
      await exchangeStarted.promise;
      expect(history.location.state).toEqual(pairingHistoryState);
      expect(gateLoads).toHaveLength(1);
      expect(peekPairingTokenFromUrl()).toBeNull();
      expect(testWindow.location.hash).toBe("");
      expect(testApi.calls.browserSession).toEqual([{ credential: "invalid-replacement" }]);

      const rejected = expect(
        submitServerAuthCredential("invalid-replacement"),
      ).rejects.toMatchObject({
        _tag: "PrimaryEnvironmentPairingCredentialRejectedError",
        message: "Invalid pairing token. Check the token and try again.",
      });
      finishExchange.resolve();
      await expect(initialGate).resolves.toEqual(requiresAuthWithError);
      await expect(gateLoads[0]).resolves.toEqual(requiresAuthWithError);
      await rejected;
      expect(testApi.calls.browserSession).toEqual([
        { credential: "invalid-replacement" },
        { credential: "invalid-replacement" },
      ]);
      await expect(fetchSessionState()).resolves.toEqual(existingSession);

      testWindow.history.replaceState({}, "", "/");
      await expect(gateLoads[1]).resolves.toEqual(requiresAuth);
      testWindow.history.replaceState({}, "", "/pair");
      await expect(gateLoads[2]).resolves.toEqual(requiresAuth);
    } finally {
      finishExchange.resolve();
      unsubscribe();
      history.destroy();
    }
  });

  it("reports a rejected URL token without caching false success", async () => {
    const cause = new EnvironmentAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-invalid-url-credential",
    });
    const testApi = await installAuthApi({
      session: () => unauthenticatedSession(LOOPBACK_AUTH),
      browserSession: () => Effect.fail(cause),
    });
    installTestBrowser("http://localhost/#token=rejected-token");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
      errorMessage: "Invalid pairing token. Check the token and try again.",
    });
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
    expect(testApi.calls.browserSession).toEqual([{ credential: "rejected-token" }]);
  });

  const tokenArb = fc
    .array(fc.constantFrom(..."aZ09._-+=&%#/:@~ 中🔑"), { minLength: 1, maxLength: 24 })
    .map((characters) => characters.join("").trim())
    .filter((token) => token.length > 0);

  const routeArb: fc.Arbitrary<string> = fc.oneof(
    fc.constantFrom("/", "/pair", "/pair/"),
    fc
      .array(fc.stringMatching(/^[a-z0-9_-]{1,10}$/u), { minLength: 1, maxLength: 4 })
      .map((segments) => `/${segments.join("/")}`),
  );

  it("keeps an authenticated browser authenticated and strips any URL token", async () => {
    const testApi = await installAuthApi({
      session: () => authenticatedSession(LOOPBACK_AUTH),
    });
    const {
      __resetServerAuthBootstrapForTests,
      peekPairingTokenFromUrl,
      resolveInitialServerAuthGateState,
    } = await import("./environments/primary");

    let runs = 0;
    await fc.assert(
      fc.asyncProperty(
        routeArb,
        tokenArb,
        fc.constantFrom("hash" as const, "query" as const),
        async (route, token, carrier) => {
          runs += 1;
          __resetServerAuthBootstrapForTests();
          testApi.calls.session = 0;
          testApi.calls.browserSession.length = 0;
          const testWindow = installTestBrowser(pairingLocation({ route, token, carrier }));
          expect(peekPairingTokenFromUrl()).toBe(token);

          await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
            status: "authenticated",
          });

          expect(testApi.calls.session).toBe(1);
          expect(testApi.calls.browserSession).toEqual([]);
          expect(peekPairingTokenFromUrl()).toBeNull();
          expect(testWindow.location.hash).not.toContain("token=");
          expect(testWindow.location.searchParams.get("token")).toBeNull();
        },
      ),
      { numRuns: 60 },
    );
    expect(runs).toBe(60);
  });

  it("exchanges an unauthenticated browser's URL token once and honors the result", async () => {
    let sessionAuthenticated = false;
    let exchangeSucceeds = true;
    const testApi = await installAuthApi({
      session: () =>
        sessionAuthenticated
          ? authenticatedSession(LOOPBACK_AUTH)
          : unauthenticatedSession(LOOPBACK_AUTH),
      browserSession: () =>
        exchangeSucceeds
          ? Effect.sync(() => {
              sessionAuthenticated = true;
              return browserSession(["orchestration:read"]);
            })
          : Effect.fail(
              new EnvironmentAuthInvalidError({
                code: "auth_invalid",
                reason: "invalid_credential",
                traceId: "trace-invalid-property",
              }),
            ),
    });
    const {
      __resetServerAuthBootstrapForTests,
      peekPairingTokenFromUrl,
      resolveInitialServerAuthGateState,
    } = await import("./environments/primary");

    let runs = 0;
    await fc.assert(
      fc.asyncProperty(
        routeArb,
        tokenArb,
        fc.constantFrom("hash" as const, "query" as const),
        fc.boolean(),
        async (route, token, carrier, succeeds) => {
          runs += 1;
          __resetServerAuthBootstrapForTests();
          testApi.calls.session = 0;
          testApi.calls.browserSession.length = 0;
          sessionAuthenticated = false;
          exchangeSucceeds = succeeds;
          const testWindow = installTestBrowser(pairingLocation({ route, token, carrier }));

          const gateState = await resolveInitialServerAuthGateState();

          expect(testApi.calls.browserSession).toEqual([{ credential: token }]);
          expect(peekPairingTokenFromUrl()).toBeNull();
          expect(testWindow.location.hash).not.toContain("token=");
          expect(testWindow.location.searchParams.get("token")).toBeNull();
          if (succeeds) {
            expect(gateState).toEqual({ status: "authenticated" });
          } else {
            expect(gateState).toEqual({
              status: "requires-auth",
              auth: LOOPBACK_AUTH,
              errorMessage: "Invalid pairing token. Check the token and try again.",
            });
            expect(sessionAuthenticated).toBe(false);
          }
        },
      ),
      { numRuns: 50 },
    );
    expect(runs).toBe(50);
  });
});
