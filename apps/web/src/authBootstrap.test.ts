import {
  AuthAdministrativeClientScopes,
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
  type AuthBrowserSessionResult,
  type AuthCreatePairingCredentialInput,
  type AuthSessionState,
  type DesktopBridge,
} from "@n9tools/contracts";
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

const openAccessSession = (auth: AuthSessionState["auth"]): AuthSessionState => ({
  authenticated: true,
  auth,
  sessionMethod: "browser-session-cookie",
  sessionId: AuthSessionId.make("open-access-session"),
  scopes: [...AuthStandardClientScopes],
  permissions: [...AuthStandardClientScopes],
  expiresAt: SESSION_EXPIRES_AT,
});

const administrativeSession = (auth: AuthSessionState["auth"]): AuthSessionState => ({
  authenticated: true,
  auth,
  sessionMethod: "browser-session-cookie",
  sessionId: AuthSessionId.make("desktop-administrative-session"),
  scopes: [...AuthAdministrativeClientScopes],
  permissions: [...AuthAdministrativeClientScopes],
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
  vi.stubGlobal("document", { title: "N9" });

  return testWindow;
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
    let currentSession = openAccessSession(DESKTOP_AUTH);
    const testApi = await installAuthApi({
      session: () => currentSession,
      browserSession: () =>
        Effect.sync(() => {
          currentSession = administrativeSession(DESKTOP_AUTH);
          return browserSession([...AuthAdministrativeClientScopes]);
        }),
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

    expect(testApi.calls.session).toBe(1);
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
  });

  it("retries the desktop bootstrap while the backend is still unreachable", async () => {
    let currentSession = openAccessSession(DESKTOP_AUTH);
    const testApi = await installAuthApi({
      session: () => currentSession,
      browserSession: () =>
        Effect.sync(() => {
          currentSession = administrativeSession(DESKTOP_AUTH);
          return browserSession([...AuthAdministrativeClientScopes]);
        }),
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
    expect(testApi.calls.session).toBe(1);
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
    "keeps an open-access browser signed in when the URL carries $suffix (cached=$cached)",
    async ({ suffix, cached }) => {
      let currentSession = openAccessSession(LOOPBACK_AUTH);
      const testApi = await installAuthApi({
        session: () => currentSession,
        browserSession: (credential) =>
          credential === "stale-token"
            ? Effect.fail(
                new EnvironmentAuthInvalidError({
                  code: "auth_invalid",
                  reason: "invalid_credential",
                  traceId: "trace-stale-token",
                }),
              )
            : Effect.sync(() => {
                currentSession = administrativeSession(LOOPBACK_AUTH);
                return browserSession([...AuthAdministrativeClientScopes]);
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
      expect(testApi.calls.browserSession).toEqual([{ credential: "stale-token" }]);
      expect(peekPairingTokenFromUrl()).toBeNull();
      expect(testWindow.location.hash).not.toContain("token=");
      expect(testWindow.location.searchParams.get("token")).toBeNull();

      // An explicit grant replacement still goes through the pairing exchange.
      testWindow.location = new URL("http://localhost/pair#token=replacement-token");
      const token = takePairingTokenFromUrl();
      expect(token).toBe("replacement-token");
      await submitServerAuthCredential(token!);

      expect(testApi.calls.browserSession).toEqual([
        { credential: "stale-token" },
        { credential: "replacement-token" },
      ]);
      await expect(fetchSessionState()).resolves.toMatchObject({
        authenticated: true,
        permissions: expect.arrayContaining(["relay:configure"]),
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

  it("falls back to an authenticated open-access session when a URL token is rejected", async () => {
    const cause = new EnvironmentAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-invalid-url-credential",
    });
    const testApi = await installAuthApi({
      session: () => openAccessSession(LOOPBACK_AUTH),
      browserSession: () => Effect.fail(cause),
    });
    installTestBrowser("http://localhost/#token=rejected-token");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(testApi.calls.browserSession).toEqual([{ credential: "rejected-token" }]);
  });

  it("upgrades an open-access desktop session with desktop bootstrap only while it lacks admin scope", async () => {
    let currentSession = openAccessSession(DESKTOP_AUTH);
    const testApi = await installAuthApi({
      session: () => currentSession,
      browserSession: () =>
        Effect.sync(() => {
          currentSession = administrativeSession(DESKTOP_AUTH);
          return browserSession([...AuthAdministrativeClientScopes]);
        }),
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
    const { __resetServerAuthBootstrapForTests, resolveInitialServerAuthGateState } =
      await import("./environments/primary");
    const { fetchSessionState } = await import("./environments/primary/auth");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(testApi.calls.session).toBe(1);
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
    await expect(fetchSessionState()).resolves.toMatchObject({
      authenticated: true,
      permissions: expect.arrayContaining(["relay:configure"]),
    });

    __resetServerAuthBootstrapForTests();
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(testApi.calls.session).toBe(3);
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
  });

  it("falls back to the open-access session when desktop bootstrap is rejected", async () => {
    const testApi = await installAuthApi({
      session: () => openAccessSession(DESKTOP_AUTH),
      browserSession: () =>
        Effect.fail(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "trace-invalid-desktop-bootstrap",
          }),
        ),
    });
    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Local",
          httpBaseUrl: "http://localhost:3773",
          wsBaseUrl: "ws://localhost:3773",
          bootstrapToken: "expired-desktop-bootstrap-token",
        },
      ],
    } as unknown as DesktopBridge;
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "authenticated",
    });
    expect(testApi.calls.browserSession).toEqual([
      { credential: "expired-desktop-bootstrap-token" },
    ]);
  });

  it.each([
    { suffix: "?token=secret-query-token", carrier: "query" },
    { suffix: "#token=secret-hash-token", carrier: "hash" },
  ])("strips $suffix before the first session request", async ({ suffix, carrier }) => {
    let requestedLocation: string | null = null;
    let testWindowRef: TestWindow | null = null;
    const testApi = await installAuthApi({
      session: () => {
        requestedLocation = testWindowRef!.location.toString();
        return openAccessSession(LOOPBACK_AUTH);
      },
      browserSession: () => Effect.succeed(browserSession([...AuthAdministrativeClientScopes])),
    });
    const testWindow = installTestBrowser(`http://localhost/pair${suffix}`);
    testWindowRef = testWindow;
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const gate = resolveInitialServerAuthGateState();
    // The one-time token is stripped synchronously before the request starts, so Referer never
    // carries it and the history-triggered gate reload joins this attempt.
    expect(new URL(testWindow.location.href).searchParams.get("token")).toBeNull();
    expect(new URL(testWindow.location.href).hash).not.toContain("token=");
    await expect(gate).resolves.toEqual({ status: "authenticated" });
    expect(requestedLocation).not.toBeNull();
    const requested = new URL(requestedLocation!);
    expect(requested.searchParams.get("token")).toBeNull();
    expect(requested.hash).not.toContain("token=");
    expect(testApi.calls.session).toBe(1);
    const expectedToken = carrier === "query" ? "secret-query-token" : "secret-hash-token";
    expect(testApi.calls.browserSession).toEqual([{ credential: expectedToken }]);
  });

  it.each([429, 500])("retries a transient HTTP %s while fetching the session", async (status) => {
    const testApi = await installAuthApi({
      session: () => openAccessSession(LOOPBACK_AUTH),
    });
    const transient = new HttpClientError.HttpClientError({
      reason: new HttpClientError.StatusCodeError({
        request: HttpClientRequest.get("http://localhost/api/auth/session"),
        response: { status } as never,
      }),
    });
    let failFirst = true;
    __setPrimaryHttpRunnerForTests((effect) => {
      if (failFirst) {
        failFirst = false;
        return Promise.reject(transient);
      }
      return testApi.run(effect);
    });
    installTestBrowser("http://localhost/");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await Promise.all([
      expect(resolveInitialServerAuthGateState()).resolves.toEqual({
        status: "authenticated",
      }),
      vi.advanceTimersByTimeAsync(1_000),
    ]);
    expect(testApi.calls.session).toBe(1);
  });

  it("retries after a single request times out beyond 10s", async () => {
    const testApi = await installAuthApi({
      session: () => openAccessSession(LOOPBACK_AUTH),
    });
    let calls = 0;
    __setPrimaryHttpRunnerForTests((effect) => {
      calls += 1;
      if (calls === 1) return new Promise(() => {});
      return testApi.run(effect);
    });
    installTestBrowser("http://localhost/");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const gate = resolveInitialServerAuthGateState();
    await Promise.all([
      expect(gate).resolves.toEqual({ status: "authenticated" }),
      (async () => {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.advanceTimersByTimeAsync(1_000);
      })(),
    ]);
    expect(calls).toBe(2);
    expect(testApi.calls.session).toBe(1);
  });

  it("caps session establishment at 2s when 503 persists", async () => {
    const testApi = await installAuthApi({
      session: () => unauthenticatedSession(LOOPBACK_AUTH),
      browserSession: () => Effect.succeed(browserSession([...AuthAdministrativeClientScopes])),
    });
    const unavailable = new HttpClientError.HttpClientError({
      reason: new HttpClientError.StatusCodeError({
        request: HttpClientRequest.get("http://localhost/api/auth/session"),
        response: { status: 503 } as never,
      }),
    });
    let runnerCalls = 0;
    __setPrimaryHttpRunnerForTests((effect) => {
      runnerCalls += 1;
      if (runnerCalls === 1) return testApi.run(effect);
      return Promise.reject(unavailable);
    });
    installTestBrowser("http://localhost/");
    const { submitServerAuthCredential } = await import("./environments/primary");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const submitted = submitServerAuthCredential("pairing-token");
    await Promise.all([
      expect(submitted).rejects.toMatchObject({
        _tag: "PrimaryEnvironmentAuthSessionTimeoutError",
        timeoutMs: 2_000,
      }),
      vi.advanceTimersByTimeAsync(2_500),
    ]);
    expect(runnerCalls).toBeGreaterThanOrEqual(2);
    expect(testApi.calls.browserSession).toEqual([{ credential: "pairing-token" }]);
  });

  it("retries a transient urlCredential exchange on an already authenticated session", async () => {
    const testApi = await installAuthApi({
      session: () => openAccessSession(LOOPBACK_AUTH),
      browserSession: () => Effect.succeed(browserSession([...AuthAdministrativeClientScopes])),
    });
    let runnerCalls = 0;
    __setPrimaryHttpRunnerForTests((effect) => {
      runnerCalls += 1;
      if (runnerCalls === 2) {
        return Promise.reject(
          new EnvironmentInternalError({
            code: "internal_error",
            reason: "browser_session_issuance_failed",
            traceId: "trace-transient-exchange",
          }),
        );
      }
      return testApi.run(effect);
    });
    installTestBrowser("http://localhost/pair#token=upgrade-token");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await Promise.all([
      expect(resolveInitialServerAuthGateState()).resolves.toEqual({
        status: "authenticated",
      }),
      vi.advanceTimersByTimeAsync(1_000),
    ]);
    expect(runnerCalls).toBe(3);
    expect(testApi.calls.session).toBe(1);
    expect(testApi.calls.browserSession).toEqual([{ credential: "upgrade-token" }]);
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

  it("upgrades an open-access browser with a URL token and falls back when the token is rejected", async () => {
    let currentSession = openAccessSession(LOOPBACK_AUTH);
    let exchangeSucceeds = true;
    const testApi = await installAuthApi({
      session: () => currentSession,
      browserSession: () =>
        exchangeSucceeds
          ? Effect.sync(() => {
              currentSession = administrativeSession(LOOPBACK_AUTH);
              return browserSession([...AuthAdministrativeClientScopes]);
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
    const { fetchSessionState } = await import("./environments/primary/auth");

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
          currentSession = openAccessSession(LOOPBACK_AUTH);
          exchangeSucceeds = succeeds;
          const testWindow = installTestBrowser(pairingLocation({ route, token, carrier }));
          expect(peekPairingTokenFromUrl()).toBe(token);

          await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
            status: "authenticated",
          });

          expect(testApi.calls.browserSession).toEqual([{ credential: token }]);
          expect(peekPairingTokenFromUrl()).toBeNull();
          expect(testWindow.location.hash).not.toContain("token=");
          expect(testWindow.location.searchParams.get("token")).toBeNull();
          const session = await fetchSessionState();
          expect(session.authenticated).toBe(true);
          if (succeeds) {
            expect(session.permissions).toContain("relay:configure");
          } else {
            expect(session.permissions).not.toContain("relay:configure");
          }
        },
      ),
      { numRuns: 250 },
    );
    expect(runs).toBe(250);
  });

  it("automatically upgrades an open-access desktop session via desktop-bootstrap", async () => {
    let currentSession = openAccessSession(DESKTOP_AUTH);
    let exchangeSucceeds = true;
    const testApi = await installAuthApi({
      session: () => currentSession,
      browserSession: () =>
        exchangeSucceeds
          ? Effect.sync(() => {
              currentSession = administrativeSession(DESKTOP_AUTH);
              return browserSession([...AuthAdministrativeClientScopes]);
            })
          : Effect.fail(
              new EnvironmentAuthInvalidError({
                code: "auth_invalid",
                reason: "invalid_credential",
                traceId: "trace-invalid-desktop-property",
              }),
            ),
    });
    const { __resetServerAuthBootstrapForTests, resolveInitialServerAuthGateState } =
      await import("./environments/primary");
    const { fetchSessionState } = await import("./environments/primary/auth");

    let runs = 0;
    await fc.assert(
      fc.asyncProperty(routeArb, tokenArb, fc.boolean(), async (route, desktopToken, succeeds) => {
        runs += 1;
        __resetServerAuthBootstrapForTests();
        testApi.calls.session = 0;
        testApi.calls.browserSession.length = 0;
        currentSession = openAccessSession(DESKTOP_AUTH);
        exchangeSucceeds = succeeds;
        const testWindow = installTestBrowser(new URL(route, "http://localhost/").toString());
        testWindow.desktopBridge = {
          getLocalEnvironmentBootstraps: () => [
            {
              id: "primary",
              label: "Local",
              httpBaseUrl: "http://localhost:3773",
              wsBaseUrl: "ws://localhost:3773",
              bootstrapToken: desktopToken,
            },
          ],
        } as unknown as DesktopBridge;

        await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
          status: "authenticated",
        });

        expect(testApi.calls.session).toBe(1);
        expect(testApi.calls.browserSession).toEqual([{ credential: desktopToken }]);
        const session = await fetchSessionState();
        expect(session.authenticated).toBe(true);
        if (succeeds) {
          expect(session.permissions).toContain("relay:configure");
        } else {
          expect(session.permissions).not.toContain("relay:configure");
        }
      }),
      { numRuns: 250 },
    );
    expect(runs).toBe(250);
  });
});
