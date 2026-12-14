// 职责：EnvironmentAuth 行为与属性测试：cookie/Bearer/DPoP、配对码、桌面与可复用开发凭证、撤销竞态。
// 边界：使用内存 SQLite 与测试时钟，不访问真实用户数据或外部 provider。
// 不变量：DPoP 交换不因重入锁自锁；被“撤销所有其他会话”追上的无状态凭证不得再签发会话。
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAdministrativeClientScopes,
  AuthStandardClientScopes,
  connectDeviceVerificationCode,
} from "@t4tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

import * as ServerConfig from "../config.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";

import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const TEST_SERVER_PORT = 13_773;

const layerServerConfig = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
        port: TEST_SERVER_PORT,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t4-auth-server-test-" })));

const layerEnvironmentAuth = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(layerServerConfig(overrides)),
  );

const makeGatedEnvironmentAuth = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Effect.gen(function* () {
    const pairingLinks = yield* PairingGrantStore.PairingGrantStore;
    const revokeInside = yield* Deferred.make<void>();
    const finishRevoke = yield* Deferred.make<void>();
    const gatedPairing = {
      ...pairingLinks,
      revokeConnectDevicesExcept: (keepProofKeyThumbprint: string | null) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(revokeInside, undefined);
          yield* Deferred.await(finishRevoke);
          return yield* pairingLinks.revokeConnectDevicesExcept(keepProofKeyThumbprint);
        }),
    };
    const serverAuth = yield* EnvironmentAuth.make.pipe(
      Effect.provideService(PairingGrantStore.PairingGrantStore, gatedPairing),
      Effect.provide(
        Layer.merge(
          ManagedPolicy.layerTest(),
          ServerSecretStore.layer.pipe(Layer.provideMerge(layerServerConfig(overrides))),
        ),
      ),
    );
    return { serverAuth, revokeInside, finishRevoke };
  });

const makeCookieRequest = (
  cookieName: string,
  sessionToken: string,
): Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]>[0] =>
  ({
    cookies: {
      [cookieName]: sessionToken,
    },
    headers: {},
  }) as unknown as Parameters<
    EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
  >[0];

const makeBearerRequest = (
  token: string,
): Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]>[0] =>
  ({
    cookies: {},
    headers: {
      authorization: `Bearer ${token}`,
    },
  }) as unknown as Parameters<
    EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
  >[0];

const requestMetadata = {
  deviceType: "desktop" as const,
  os: "macOS",
  browser: "Chrome",
  ipAddress: "192.168.1.23",
};

// oxlint-disable-next-line t4code/no-manual-effect-runtime-in-tests -- fast-check owns the async case loop; each case runs the already-captured auth service off the test layer.
const runEffect = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const runEffectWithClock =
  (clock: Clock.Clock) =>
  <A, E>(effect: Effect.Effect<A, E>) =>
    // oxlint-disable-next-line t4code/no-manual-effect-runtime-in-tests -- fast-check owns the async case loop; each case runs the already-captured auth service with the test clock.
    Effect.runPromise(Effect.provideService(effect, Clock.Clock, clock));

it.layer(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))(
  "EnvironmentAuth.layer",
  (it) => {
    it.effect("exchanges the reusable dev token for a local scoped OAuth session", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const token = "reusable-dev-auth-token-that-is-long-enough";
        const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          token,
          ["orchestration:read"],
          requestMetadata,
        );

        expect(exchanged.access_token).not.toBe(token);
        expect(exchanged.scope).toBe("orchestration:read");
        const dpop = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          token,
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: "test-proof-key" },
        );
        expect(dpop.access_token).not.toBe(token);
        expect(dpop.access_token).not.toBe(exchanged.access_token);
        expect(dpop.token_type).toBe("DPoP");
        expect(dpop.scope).toBe("orchestration:read");

        const secondBearer = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          token,
          ["orchestration:read"],
          requestMetadata,
        );
        const firstSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(exchanged.access_token),
        );
        const secondSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(secondBearer.access_token),
        );
        expect(firstSession.subject).toBe("reusable-dev-token-child");
        expect(secondSession.subject).toBe("reusable-dev-token-child");
        expect((yield* sessions.verify(token)).subject).toBe("reusable-dev-token");
        const before = yield* serverAuth.listClientSessions(firstSession.sessionId);
        const denied = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(token, ["review:write"], requestMetadata)
          .pipe(Effect.flip);
        expect(denied._tag).toBe("ServerAuthScopeNotGrantedError");
        const empty = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(token, [], requestMetadata)
          .pipe(Effect.flip);
        expect(empty._tag).toBe("ServerAuthScopeNotGrantedError");
        expect(yield* serverAuth.listClientSessions(firstSession.sessionId)).toEqual(before);
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            mode: "web",
            devUrl: new URL("http://127.0.0.1:5173"),
            devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
          }),
        ),
      ),
    );

    it.effect("prefers a bearer token over a stale legacy cookie", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const bearer = yield* serverAuth.issueSession();
        const verified = yield* serverAuth.authenticateHttpRequest({
          cookies: { [sessions.legacyCookieName ?? "t4_session"]: "stale" },
          headers: { authorization: `Bearer ${bearer.token}` },
        } as never);

        expect(verified.sessionId).toBe(bearer.sessionId);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect(
      "holds an untrusted T4 Connect device until it is approved, and revocation cuts it off",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const deviceKey = "Kq3vZ8sYbTn0eW1pLr5uXc7dHf9gJm2aQs4tVw6yBzE";
          const admin = yield* serverAuth.issueSession({ label: "Owner" });
          const exchange = (credential: string) =>
            serverAuth.exchangeBootstrapCredentialForAccessToken(
              credential,
              undefined,
              requestMetadata,
              { proofKeyThumbprint: deviceKey },
            );

          // Relay mints can arrive together; they must share one request and one code.
          const mint = serverAuth.issueConnectCredential({
            proofKeyThumbprint: deviceKey,
            requireApproval: true,
          });
          const [requested, concurrent] = yield* Effect.all([mint, mint], {
            concurrency: "unbounded",
          });
          expect(concurrent.credential).toBe(requested.credential);
          expect((yield* exchange(requested.credential).pipe(Effect.flip))._tag).toBe(
            "ServerAuthConnectApprovalPendingError",
          );
          const [request] = (yield* serverAuth.listPairingLinks()).filter(
            (link) => link.connectDeviceRequest !== undefined,
          );
          expect(request?.connectDeviceRequest).toEqual({
            verificationCode: connectDeviceVerificationCode(deviceKey),
            client: requestMetadata,
          });
          // A retry through the relay keeps the one request the approver is looking at.
          const retried = yield* serverAuth.issueConnectCredential({
            proofKeyThumbprint: deviceKey,
            requireApproval: true,
          });
          expect(retried.credential).toBe(requested.credential);

          expect(yield* serverAuth.approveConnectDevice(request!.id)).toBe(true);
          // A stale prompt on another client must not report denying an approved device.
          expect(yield* serverAuth.revokePairingLink(request!.id)).toBe(false);
          expect(
            (yield* serverAuth.listPairingLinks()).some((link) => link.connectDeviceRequest),
          ).toBe(false);
          yield* exchange(requested.credential);
          expect(
            (yield* serverAuth.listConnectDevices()).map((device) => device.proofKeyThumbprint),
          ).toEqual([deviceKey]);

          const refreshed = yield* serverAuth.issueConnectCredential({
            proofKeyThumbprint: deviceKey,
            requireApproval: true,
          });
          yield* exchange(refreshed.credential);

          const deviceSessions = () =>
            serverAuth
              .listClientSessions(admin.sessionId)
              .pipe(
                Effect.map((sessions) =>
                  sessions.filter(
                    (session) => session.subject === EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
                  ),
                ),
              );
          // A credential minted before revocation must not let the device back in afterwards.
          const unspent = yield* serverAuth.issueConnectCredential({
            proofKeyThumbprint: deviceKey,
            requireApproval: true,
          });
          const [oldestDeviceSession, newestDeviceSession] = yield* deviceSessions();
          expect(newestDeviceSession).toBeDefined();
          // Authorized clients lists T4 Connect sessions under this name.
          expect(newestDeviceSession?.client.label).toBe("T4 Connect");
          // Revoking any one of the device's sessions ends all of them and its trust.
          expect(
            yield* serverAuth.revokeClientSession(admin.sessionId, oldestDeviceSession!.sessionId),
          ).toBe(true);
          expect(yield* deviceSessions()).toEqual([]);
          expect(yield* serverAuth.listConnectDevices()).toEqual([]);
          expect((yield* exchange(unspent.credential).pipe(Effect.flip))._tag).toBe(
            "ServerAuthInvalidCredentialError",
          );
          expect(yield* serverAuth.listConnectDevices()).toEqual([]);
          const afterRevoke = yield* serverAuth.issueConnectCredential({
            proofKeyThumbprint: deviceKey,
            requireApproval: true,
          });
          expect((yield* exchange(afterRevoke.credential).pipe(Effect.flip))._tag).toBe(
            "ServerAuthConnectApprovalPendingError",
          );
          // Deny sticks: retries get the dead request back instead of a fresh prompt.
          const [denied] = (yield* serverAuth.listPairingLinks()).filter(
            (link) => link.connectDeviceRequest !== undefined,
          );
          expect(yield* serverAuth.revokePairingLink(denied!.id)).toBe(true);
          const afterDeny = yield* serverAuth.issueConnectCredential({
            proofKeyThumbprint: deviceKey,
            requireApproval: true,
          });
          expect(afterDeny.credential).toBe(afterRevoke.credential);
          expect((yield* exchange(afterDeny.credential).pipe(Effect.flip))._tag).toBe(
            "ServerAuthInvalidCredentialError",
          );
          expect(
            (yield* serverAuth.listPairingLinks()).some((link) => link.connectDeviceRequest),
          ).toBe(false);
        }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("renews a pairing-link DPoP session in place while its device keeps using it", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const admin = yield* serverAuth.issueSession({ label: "Owner" });
        const key = makeDpopKey();
        const other = makeDpopKey();
        const pair = (proofKeyThumbprint?: string) =>
          serverAuth
            .issuePairingCredential({ scopes: ["orchestration:read"] })
            .pipe(
              Effect.flatMap((pairing) =>
                serverAuth.exchangeBootstrapCredentialForAccessToken(
                  pairing.credential,
                  undefined,
                  requestMetadata,
                  proofKeyThumbprint ? { proofKeyThumbprint } : undefined,
                ),
              ),
            );
        const sessionExpiry = (sessionId: string) =>
          serverAuth
            .listClientSessions(admin.sessionId)
            .pipe(
              Effect.map(
                (sessions) =>
                  sessions.find((session) => session.sessionId === sessionId)?.expiresAt
                    .epochMilliseconds,
              ),
            );

        const paired = yield* pair(key.thumbprint);
        expect(paired.expires_in).toBe(60 * 60);
        const { sessionId } = yield* sessions.verify(paired.access_token);
        const pairedAt = (yield* DateTime.now).epochMilliseconds;
        // Listed for the whole renewal window, so an idle device can still be revoked.
        expect(yield* sessionExpiry(sessionId)).toBe(pairedAt + 30 * 24 * 60 * 60 * 1000);

        yield* TestClock.adjust("20 days");
        const replay = new EnvironmentAuth.ServerAuthInvalidCredentialError({
          dpopFailureReason: "replay",
        });
        const rejected = yield* serverAuth
          .renewAccessToken(paired.access_token, key.thumbprint, Effect.fail(replay))
          .pipe(Effect.flip);
        expect(rejected).toBe(replay);
        expect(yield* sessionExpiry(sessionId)).toBe(pairedAt + 30 * 24 * 60 * 60 * 1000);

        const renewed = yield* serverAuth.renewAccessToken(
          paired.access_token,
          key.thumbprint,
          Effect.void,
        );
        expect(renewed.scope).toBe("orchestration:read");
        const verified = yield* sessions.verify(renewed.access_token);
        expect(verified.sessionId).toBe(sessionId);
        expect(yield* sessionExpiry(sessionId)).toBe(pairedAt + 50 * 24 * 60 * 60 * 1000);

        const refused = (token: string, thumbprint: string) =>
          serverAuth
            .renewAccessToken(
              token,
              thumbprint,
              Effect.die("Invalid credentials cannot consume a proof."),
            )
            .pipe(Effect.flip);
        const wrongKey = yield* refused(renewed.access_token, other.thumbprint);
        expect(wrongKey._tag).toBe("ServerAuthInvalidCredentialError");
        expect(wrongKey).not.toHaveProperty("credentialFailureReason");
        // Bearer and T4 Connect sessions keep their fixed lifetimes, so unlinking still cuts off.
        const bearer = yield* pair();
        const nonRenewableBearer = yield* refused(bearer.access_token, key.thumbprint);
        expect(nonRenewableBearer._tag).toBe("ServerAuthInvalidCredentialError");
        expect(nonRenewableBearer).not.toHaveProperty("credentialFailureReason");
        const connect = yield* serverAuth.issueConnectCredential({
          proofKeyThumbprint: key.thumbprint,
          requireApproval: false,
        });
        const connected = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          connect.credential,
          undefined,
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        const nonRenewableConnect = yield* refused(connected.access_token, key.thumbprint);
        expect(nonRenewableConnect._tag).toBe("ServerAuthInvalidCredentialError");
        expect(nonRenewableConnect).not.toHaveProperty("credentialFailureReason");

        // Inside the renewed window, so only the revocation can refuse it.
        expect(yield* serverAuth.revokeClientSession(admin.sessionId, sessionId)).toBe(true);
        expect(yield* refused(renewed.access_token, key.thumbprint)).toMatchObject({
          _tag: "ServerAuthInvalidCredentialError",
          credentialFailureReason: "session_revoked",
        });

        // Idle past the window, the device pairs again.
        const idle = yield* pair(key.thumbprint);
        yield* TestClock.adjust("31 days");
        expect(yield* refused(idle.access_token, key.thumbprint)).toMatchObject({
          _tag: "ServerAuthInvalidCredentialError",
          credentialFailureReason: "session_expired",
        });
        expect(
          yield* serverAuth
            .authenticateHttpRequest(makeBearerRequest(bearer.access_token))
            .pipe(Effect.flip),
        ).toMatchObject({
          _tag: "ServerAuthInvalidCredentialError",
          credentialFailureReason: "session_expired",
        });
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("a pairing code bound to a device key pairs only that device, renewably", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const admin = yield* serverAuth.issueSession({ label: "Owner" });
        const key = makeDpopKey();
        const other = makeDpopKey();
        const pairing = yield* serverAuth.issuePairingCredential({}, key.thumbprint);
        const redeem = (thumbprint?: string) =>
          serverAuth.exchangeBootstrapCredentialForAccessToken(
            pairing.credential,
            undefined,
            requestMetadata,
            thumbprint ? { proofKeyThumbprint: thumbprint } : undefined,
          );

        // A code read off the network is useless without the device's key.
        expect((yield* Effect.flip(redeem(other.thumbprint)))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );
        expect((yield* Effect.flip(redeem()))._tag).toBe("ServerAuthInvalidCredentialError");
        const paired = yield* redeem(key.thumbprint);
        const { sessionId } = yield* sessions.verify(paired.access_token);
        expect(
          (yield* serverAuth.listClientSessions(admin.sessionId)).some(
            (session) => session.sessionId === sessionId,
          ),
        ).toBe(true);
        yield* TestClock.adjust("2 hours");
        const renewed = yield* serverAuth.renewAccessToken(
          paired.access_token,
          key.thumbprint,
          Effect.void,
        );
        expect((yield* sessions.verify(renewed.access_token)).sessionId).toBe(sessionId);

        expect(yield* serverAuth.revokeClientSession(admin.sessionId, sessionId)).toBe(true);
        const refused = yield* serverAuth
          .renewAccessToken(renewed.access_token, key.thumbprint, Effect.void)
          .pipe(Effect.flip);
        expect(refused._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("renews a peer link's session while it is used, and no other MCP client's", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const day = 24 * 60 * 60 * 1000;
        const issue = (peerLink: boolean) =>
          serverAuth.issueMcpClientSession({
            label: peerLink ? "T4 · A" : "ChatGPT",
            access: "auto",
            peerLink,
            client: requestMetadata,
          });
        const use = (session: { readonly token: string }) =>
          serverAuth.authenticateMcpClient(makeBearerRequest(session.token)).pipe(
            Effect.map((client) => client.linkExpiresAt?.epochMilliseconds ?? null),
            Effect.catchTags({
              ServerAuthInvalidCredentialError: () => Effect.succeed("refused" as const),
            }),
          );
        const listedExpiry = (session: { readonly sessionId: string }) =>
          serverAuth
            .listSessions()
            .pipe(
              Effect.map(
                (sessions) =>
                  sessions.find((listed) => listed.sessionId === session.sessionId)?.expiresAt
                    .epochMilliseconds,
              ),
            );
        const issuedAt = (yield* DateTime.now).epochMilliseconds;
        const used = yield* issue(true);
        const idle = yield* issue(true);
        const revoked = yield* issue(true);
        const outside = yield* issue(false);

        // Within a day of its full lifetime, a call leaves the session row alone.
        yield* TestClock.adjust("12 hours");
        expect(yield* use(used)).toBe(issuedAt + 30 * day);
        expect(yield* listedExpiry(used)).toBe(issuedAt + 30 * day);

        yield* TestClock.adjust("468 hours");
        expect(yield* use(used)).toBe(issuedAt + 50 * day);
        expect(yield* listedExpiry(used)).toBe(issuedAt + 50 * day);
        expect(yield* use(outside)).toBeNull();
        expect(yield* listedExpiry(outside)).toBe(issuedAt + 30 * day);
        expect(yield* serverAuth.revokeSession(revoked.sessionId)).toBe(true);
        expect(yield* use(revoked)).toBe("refused");

        // Day 40: past the token's own 30 days, so only the renewal keeps the used link.
        yield* TestClock.adjust("20 days");
        expect(yield* use(used)).toBe(issuedAt + 70 * day);
        expect(yield* use(idle)).toBe("refused");
        expect(yield* use(outside)).toBe("refused");
        expect(yield* use(revoked)).toBe("refused");
        expect(yield* listedExpiry(idle)).toBeUndefined();
        expect(yield* listedExpiry(revoked)).toBeUndefined();

        // Renewed links still end 30 days after their last use.
        yield* TestClock.adjust("30 days");
        expect(yield* use(used)).toBe("refused");
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("preserves pairing grants after rejecting scopes they do not grant", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const pairingCredential = yield* serverAuth.issuePairingCredential({
          scopes: ["orchestration:read", "orchestration:operate"],
        });

        const error = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(
            pairingCredential.credential,
            ["access:write"],
            requestMetadata,
          )
          .pipe(Effect.flip);

        expect(error._tag).toBe("ServerAuthScopeNotGrantedError");
        expect((yield* serverAuth.listPairingLinks()).map((link) => link.id)).toContain(
          pairingCredential.id,
        );
        expect(yield* serverAuth.listSessions()).toEqual([]);

        const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          pairingCredential.credential,
          ["orchestration:read"],
          requestMetadata,
        );
        const session = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(token.access_token),
        );

        expect(token.scope).toBe("orchestration:read");
        expect(session.scopes).toEqual(["orchestration:read"]);
        expect((yield* serverAuth.listPairingLinks()).map((link) => link.id)).not.toContain(
          pairingCredential.id,
        );
        const reused = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(
            pairingCredential.credential,
            ["orchestration:read"],
            requestMetadata,
          )
          .pipe(Effect.flip);
        expect(reused._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect.each([
      { label: "omits scope", requestedScopes: undefined },
      {
        label: "requests unsupported permissions alongside a granted one",
        requestedScopes: ["orchestration:read", "access:write"] as const,
      },
    ])("inherits a constrained pairing grant when token exchange $label", ({ requestedScopes }) =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const pairingCredential = yield* serverAuth.issuePairingCredential({
          scopes: ["orchestration:read"],
        });

        const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          pairingCredential.credential,
          requestedScopes,
          requestMetadata,
        );

        expect(token.scope).toBe("orchestration:read");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect(
      "preserves a rejected MCP pairing code for exactly one concurrent lower-access retry",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const pairing = yield* serverAuth.issuePairingCredential({
            scopes: ["orchestration:read"],
          });

          const rejected = yield* Effect.flip(
            serverAuth.consumeMcpApprovalCode(pairing.credential, "full-access"),
          );
          expect(rejected).toMatchObject({
            _tag: "ServerAuthMcpApprovalCodeError",
            reason: "insufficient_scope",
          });

          const retry = Effect.result(
            serverAuth.consumeMcpApprovalCode(pairing.credential, "read-only"),
          );
          const results = yield* Effect.all([retry, retry], { concurrency: "unbounded" });

          expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
          expect(results.filter((result) => result._tag === "Failure")).toMatchObject([
            { failure: { _tag: "ServerAuthMcpApprovalCodeError", reason: "unknown_or_used" } },
          ]);
        }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("spends peer-link pairing codes only for the chosen link access", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const pairing = yield* serverAuth.issuePairingCredential({
          access: "approval-required",
          purpose: "peer-link",
        });
        expect(pairing.purpose).toBe("peer-link");

        const ordinarySession = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(pairing.credential, undefined, requestMetadata)
          .pipe(Effect.flip);
        expect(ordinarySession._tag).toBe("ServerAuthInvalidCredentialError");

        for (const input of [
          { access: "approval-required", peerLink: false },
          { access: "auto", peerLink: true },
        ] as const) {
          const rejected = yield* serverAuth
            .consumeMcpApprovalCode(pairing.credential, input.access, input.peerLink)
            .pipe(Effect.flip);
          expect(rejected._tag).toBe("ServerAuthMcpApprovalCodeError");
        }

        expect(
          yield* serverAuth.consumeMcpApprovalCode(pairing.credential, "approval-required", true),
        ).toBe("approval-required");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("narrows seeded desktop grants to the requested scopes", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
        );
        const session = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(token.access_token),
        );

        expect(token.scope).toBe("orchestration:read");
        expect(session.scopes).toEqual(["orchestration:read"]);
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect("rotates desktop bearer sessions without accumulating authorized clients", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const browser = yield* serverAuth.createBrowserSession(
          "desktop-bootstrap-token",
          requestMetadata,
        );
        const browserSession = yield* serverAuth.authenticateHttpRequest(
          makeCookieRequest(sessions.cookieName, browser.sessionToken),
        );
        const staleSessions = yield* Effect.forEach([1, 2, 3], () =>
          sessions.issue({ subject: "desktop-bootstrap", method: "bearer-access-token" }),
        );
        const pairing = yield* serverAuth.issuePairingCredential();
        const paired = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          pairing.credential,
          undefined,
          { ...requestMetadata, label: "T4 Desktop" },
        );
        const first = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          undefined,
          requestMetadata,
        );
        const firstSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(first.access_token),
        );
        const second = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          undefined,
          requestMetadata,
        );

        const active = yield* serverAuth.listSessions();
        const firstError = yield* serverAuth
          .authenticateHttpRequest(makeBearerRequest(first.access_token))
          .pipe(Effect.flip);
        const secondSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(second.access_token),
        );

        expect(active).toHaveLength(3);
        expect(active.map((entry) => entry.sessionId)).toContain(browserSession.sessionId);
        expect(active.map((entry) => entry.sessionId)).toContain(secondSession.sessionId);
        expect(active.map((entry) => entry.sessionId)).not.toContain(firstSession.sessionId);
        expect(firstError._tag).toBe("ServerAuthInvalidCredentialError");
        for (const stale of staleSessions) {
          const error = yield* sessions.verify(stale.token).pipe(Effect.flip);
          expect(error._tag).toBe("SessionTokenRevokedError");
        }
        const pairedSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(paired.access_token),
        );
        expect(pairedSession.subject).toBe("one-time-token");
        expect(active.map((entry) => entry.sessionId)).toContain(pairedSession.sessionId);
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            desktopBootstrapToken: "desktop-bootstrap-token",
          }),
        ),
      ),
    );

    it.effect("issues startup pairing URLs that bootstrap administrative sessions", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;

        const pairingUrl = yield* serverAuth.issueStartupPairingUrl("http://127.0.0.1:3773");
        const token = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token");
        const listedPairingLinks = yield* serverAuth.listPairingLinks();
        expect(token).toBeTruthy();
        expect(
          listedPairingLinks.some(
            (pairingLink) => pairingLink.subject === "administrative-bootstrap",
          ),
        ).toBe(false);

        const exchanged = yield* serverAuth.createBrowserSession(token ?? "", requestMetadata);
        const verified = yield* serverAuth.authenticateHttpRequest(
          makeCookieRequest(sessions.cookieName, exchanged.sessionToken),
        );

        expect(verified.scopes).toEqual(AuthAdministrativeClientScopes);
        expect(verified.subject).toBe("administrative-bootstrap");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect(
      "lists pairing links and revokes other sessions while keeping the administrative session",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;

          const administrativeExchange = yield* serverAuth.createBrowserSession(
            "desktop-bootstrap-token",
            requestMetadata,
          );
          const administrativeSession = yield* serverAuth.authenticateHttpRequest(
            makeCookieRequest(sessions.cookieName, administrativeExchange.sessionToken),
          );
          const pairingCredential = yield* serverAuth.issuePairingCredential({
            label: "Julius iPhone",
          });
          const listedPairingLinks = yield* serverAuth.listPairingLinks();
          const clientExchange = yield* serverAuth.createBrowserSession(
            pairingCredential.credential,
            {
              ...requestMetadata,
              deviceType: "mobile",
              os: "iOS",
              browser: "Safari",
              ipAddress: "192.168.1.88",
            },
          );
          const clientSession = yield* serverAuth.authenticateHttpRequest(
            makeCookieRequest(sessions.cookieName, clientExchange.sessionToken),
          );
          const clientsBeforeRevoke = yield* serverAuth.listClientSessions(
            administrativeSession.sessionId,
          );
          const unspentCode = yield* serverAuth.issuePairingCredential({ label: "unspent" });
          const unspentApproval = yield* serverAuth.issuePairingCredential({
            access: "read-only",
          });
          const revokedCount = yield* serverAuth.revokeOtherClientSessions(
            administrativeSession.sessionId,
          );
          const clientsAfterRevoke = yield* serverAuth.listClientSessions(
            administrativeSession.sessionId,
          );
          expect(
            (yield* serverAuth
              .createBrowserSession(unspentCode.credential, requestMetadata)
              .pipe(Effect.exit))._tag,
          ).toBe("Failure");
          expect(
            (yield* serverAuth
              .consumeMcpApprovalCode(unspentApproval.credential, "read-only")
              .pipe(Effect.exit))._tag,
          ).toBe("Failure");

          expect(listedPairingLinks.map((entry) => entry.id)).toContain(pairingCredential.id);
          expect(listedPairingLinks.find((entry) => entry.id === pairingCredential.id)?.label).toBe(
            "Julius iPhone",
          );
          expect(clientsBeforeRevoke).toHaveLength(2);
          expect(
            clientsBeforeRevoke.find((entry) => entry.sessionId === administrativeSession.sessionId)
              ?.current,
          ).toBe(true);
          expect(
            clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)
              ?.current,
          ).toBe(false);
          expect(
            clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
              .label,
          ).toBe("Julius iPhone");
          expect(
            clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
              .deviceType,
          ).toBe("mobile");
          expect(revokedCount).toBe(1);
          expect(clientsAfterRevoke).toHaveLength(1);
          expect(clientsAfterRevoke[0]?.sessionId).toBe(administrativeSession.sessionId);
        }).pipe(
          Effect.provide(
            layerEnvironmentAuth({
              desktopBootstrapToken: "desktop-bootstrap-token",
            }),
          ),
        ),
    );

    it.effect("issues no session to an exchange that revoking all others overtook", () =>
      Effect.gen(function* () {
        const pairingLinks = yield* PairingGrantStore.PairingGrantStore;
        let afterSpend: Effect.Effect<void> = Effect.void;
        const serverAuth = yield* EnvironmentAuth.make.pipe(
          Effect.provideService(PairingGrantStore.PairingGrantStore, {
            ...pairingLinks,
            consume: (credential, input) =>
              pairingLinks.consume(credential, input).pipe(Effect.tap(() => afterSpend)),
          }),
          Effect.provide(
            Layer.merge(
              ManagedPolicy.layerTest(),
              ServerSecretStore.layer.pipe(Layer.provideMerge(layerServerConfig())),
            ),
          ),
        );
        const owner = yield* serverAuth.issueSession();
        const succeeded = { onFailure: () => false, onSuccess: () => true };
        const exchanges = [
          (credential: string) =>
            serverAuth
              .createBrowserSession(credential, requestMetadata)
              .pipe(Effect.match(succeeded)),
          (credential: string) =>
            serverAuth
              .exchangeBootstrapCredentialForAccessToken(credential, undefined, requestMetadata)
              .pipe(Effect.match(succeeded)),
        ];
        for (const exchange of exchanges) {
          const pairing = yield* serverAuth.issuePairingCredential();
          afterSpend = serverAuth.revokeOtherClientSessions(owner.sessionId).pipe(Effect.orDie);
          const exchanged = yield* exchange(pairing.credential);
          afterSpend = Effect.void;

          expect(exchanged).toBe(false);
          expect((yield* serverAuth.listSessions()).map((session) => session.sessionId)).toEqual([
            owner.sessionId,
          ]);
        }
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("serializes createPairingLink with revoking other client sessions", () =>
      Effect.gen(function* () {
        const { serverAuth, revokeInside, finishRevoke } = yield* makeGatedEnvironmentAuth();
        const owner = yield* serverAuth.issueSession();
        const revokeFiber = yield* Effect.forkChild(
          serverAuth.revokeOtherClientSessions(owner.sessionId).pipe(Effect.orDie),
          { startImmediately: true },
        );
        yield* Deferred.await(revokeInside);
        const created = yield* Deferred.make<string>();
        const createFiber = yield* Effect.forkChild(
          serverAuth
            .createPairingLink({ label: "serialized" })
            .pipe(Effect.tap((link) => Deferred.succeed(created, link.id))),
          { startImmediately: true },
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(created)).toBe(false);
        yield* Deferred.succeed(finishRevoke, undefined);
        yield* Fiber.join(revokeFiber);
        const link = yield* Fiber.join(createFiber);
        expect(link.label).toBe("serialized");
        expect((yield* serverAuth.listPairingLinks()).map((entry) => entry.id)).toContain(link.id);
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("does not trust a Connect device when the exchange grants no scopes", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const key = makeDpopKey();
        const connect = yield* serverAuth.issueConnectCredential({
          proofKeyThumbprint: key.thumbprint,
          requireApproval: false,
        });
        const failure = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(connect.credential, [], requestMetadata, {
            proofKeyThumbprint: key.thumbprint,
          })
          .pipe(Effect.flip);
        expect(failure._tag).toBe("ServerAuthScopeNotGrantedError");
        expect(
          (yield* serverAuth.listConnectDevices()).map((device) => device.proofKeyThumbprint),
        ).not.toContain(key.thumbprint);

        const granted = yield* serverAuth.issueConnectCredential({
          proofKeyThumbprint: key.thumbprint,
          requireApproval: false,
        });
        yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          granted.credential,
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        expect(
          (yield* serverAuth.listConnectDevices()).map((device) => device.proofKeyThumbprint),
        ).toContain(key.thumbprint);
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect(
      "completes concurrent DPoP exchanges racing with revocation without self-deadlock",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const owner = yield* serverAuth.issueSession();
          const key = makeDpopKey();
          const exchange = () =>
            serverAuth.exchangeBootstrapCredentialForAccessToken(
              "desktop-bootstrap-token",
              ["orchestration:read"],
              requestMetadata,
              { proofKeyThumbprint: key.thumbprint },
            );
          const concurrent = yield* Effect.all([exchange(), exchange()], {
            concurrency: "unbounded",
          });
          expect(concurrent).toHaveLength(2);
          const raced = yield* Effect.all(
            [
              exchange().pipe(Effect.result),
              exchange().pipe(Effect.result),
              serverAuth.revokeOtherClientSessions(owner.sessionId).pipe(Effect.result),
            ],
            { concurrency: "unbounded" },
          );
          expect(raced[2]._tag).toBe("Success");
          for (const result of raced.slice(0, 2)) {
            if (result._tag === "Failure") {
              expect(result.failure._tag).toBe("ServerAuthInvalidCredentialError");
              if (result.failure._tag === "ServerAuthInvalidCredentialError") {
                expect(result.failure.credentialFailureReason).toBe("session_revoked");
              }
            }
          }
        }).pipe(
          Effect.provide(
            layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" }),
          ),
        ),
    );

    it.effect("refuses an overtaken DPoP exchange of a stateless desktop grant", () =>
      Effect.gen(function* () {
        const { serverAuth, revokeInside, finishRevoke } = yield* makeGatedEnvironmentAuth({
          desktopBootstrapToken: "desktop-bootstrap-token",
        });
        const owner = yield* serverAuth.issueSession();
        const revokeFiber = yield* Effect.forkChild(
          serverAuth.revokeOtherClientSessions(owner.sessionId).pipe(Effect.orDie),
          { startImmediately: true },
        );
        yield* Deferred.await(revokeInside);
        const exchangeFiber = yield* Effect.forkChild(
          serverAuth
            .exchangeBootstrapCredentialForAccessToken(
              "desktop-bootstrap-token",
              ["orchestration:read"],
              requestMetadata,
              { proofKeyThumbprint: makeDpopKey().thumbprint },
            )
            .pipe(Effect.result),
          { startImmediately: true },
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Deferred.succeed(finishRevoke, undefined);
        yield* Fiber.join(revokeFiber);
        const result = yield* Fiber.join(exchangeFiber);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure._tag).toBe("ServerAuthInvalidCredentialError");
          if (result.failure._tag === "ServerAuthInvalidCredentialError") {
            expect(result.failure.credentialFailureReason).toBe("session_revoked");
          }
        }
        expect((yield* serverAuth.listSessions()).map((session) => session.sessionId)).toEqual([
          owner.sessionId,
        ]);
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect("refuses an overtaken DPoP exchange of a reusable dev token", () => {
      const credential = "reusable-dev-auth-token-that-is-long-enough";
      const overrides = {
        mode: "web" as const,
        devUrl: new URL("http://127.0.0.1:5173"),
        devAuthToken: Redacted.make(credential),
      };
      return Effect.gen(function* () {
        const { serverAuth, revokeInside, finishRevoke } =
          yield* makeGatedEnvironmentAuth(overrides);
        const sessions = yield* SessionStore.SessionStore;
        const devSession = yield* sessions.verify(credential);
        const revokeFiber = yield* Effect.forkChild(
          serverAuth.revokeOtherClientSessions(devSession.sessionId).pipe(Effect.orDie),
          { startImmediately: true },
        );
        yield* Deferred.await(revokeInside);
        const exchangeFiber = yield* Effect.forkChild(
          serverAuth
            .exchangeBootstrapCredentialForAccessToken(
              credential,
              ["orchestration:read"],
              requestMetadata,
              { proofKeyThumbprint: makeDpopKey().thumbprint },
            )
            .pipe(Effect.result),
          { startImmediately: true },
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Deferred.succeed(finishRevoke, undefined);
        yield* Fiber.join(revokeFiber);
        const result = yield* Fiber.join(exchangeFiber);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure._tag).toBe("ServerAuthInvalidCredentialError");
          if (result.failure._tag === "ServerAuthInvalidCredentialError") {
            expect(result.failure.credentialFailureReason).toBe("session_revoked");
          }
        }
        expect((yield* serverAuth.listSessions()).map((session) => session.sessionId)).toEqual([
          devSession.sessionId,
        ]);
      }).pipe(Effect.provide(layerEnvironmentAuth(overrides)));
    });

    it.effect("accepts cookie sessions on socket upgrades only from the app's own origins", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const pairing = yield* serverAuth.issuePairingCredential();
        const exchanged = yield* serverAuth.createBrowserSession(
          pairing.credential,
          requestMetadata,
        );
        const upgrade = (headers: Record<string, string>) =>
          serverAuth.authenticateWebSocketUpgrade(
            {
              url: "/ws",
              cookies: { [sessions.cookieName]: exchanged.sessionToken },
              headers: { host: "192.168.1.50:3773", ...headers },
            } as never,
            "rpc",
          );
        const sessionId = (yield* sessions.verify(exchanged.sessionToken)).sessionId;

        yield* upgrade({ origin: "http://192.168.1.50:3773" });
        yield* upgrade({
          origin: "https://box.tail1234.ts.net",
          "x-forwarded-host": "box.tail1234.ts.net",
        });
        yield* upgrade({ origin: "t4code://app" });
        yield* upgrade({ origin: "http://localhost:5733" });
        expect((yield* upgrade({})).sessionId).toBe(sessionId);

        const otherPort = yield* Effect.flip(upgrade({ origin: "http://192.168.1.50:8080" }));
        expect(otherPort._tag).toBe("ServerAuthInvalidCredentialError");
        const opaque = yield* Effect.flip(upgrade({ origin: "null" }));
        expect(opaque._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            mode: "web",
            host: "192.168.1.50",
            devUrl: new URL("http://localhost:5733"),
          }),
        ),
      ),
    );

    it.effect("accepts cookie sessions on HTTP requests only from the app's own origins", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const pairing = yield* serverAuth.issuePairingCredential();
        const exchanged = yield* serverAuth.createBrowserSession(
          pairing.credential,
          requestMetadata,
        );
        const post = (headers: Record<string, string>) =>
          serverAuth.authenticateHttpRequest({
            cookies: { [sessions.cookieName]: exchanged.sessionToken },
            headers: { host: "localhost:13773", ...headers },
          } as never);

        yield* post({ origin: "http://192.168.1.50:5733", "sec-fetch-site": "same-origin" });
        const session = yield* post({ origin: "http://localhost:13773" });
        // A client learns which session is its own, to tell its answers from another client's.
        const own = yield* serverAuth.getSessionState({
          cookies: { [sessions.cookieName]: exchanged.sessionToken },
          headers: { host: "localhost:13773", origin: "http://localhost:13773" },
        } as never);
        expect(own.sessionId).toBe(session.sessionId);

        const otherPort = yield* Effect.flip(
          post({
            origin: "http://localhost:3000",
            "sec-fetch-site": "same-site",
          }),
        );
        expect(otherPort._tag).toBe("ServerAuthInvalidCredentialError");
        const state = yield* serverAuth.getSessionState({
          cookies: { [sessions.cookieName]: exchanged.sessionToken },
          headers: { host: "localhost:13773", origin: "http://localhost:3000" },
        } as never);
        expect(state.authenticated).toBe(false);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect.each(["Bearer"])(
      "accepts %s for HTTP and socket upgrades regardless of page origin",
      (scheme) =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const bearer = yield* serverAuth.issueSession();
          const request = {
            url: "/ws",
            cookies: {},
            headers: {
              host: "192.168.1.50:3773",
              origin: "http://192.168.1.50:8080",
              authorization: `${scheme} ${bearer.token}`,
            },
          } as never;
          const verified = yield* serverAuth.authenticateWebSocketUpgrade(request, "rpc");
          expect(verified.sessionId).toBe(bearer.sessionId);
          expect((yield* serverAuth.authenticateHttpRequest(request)).sessionId).toBe(
            bearer.sessionId,
          );
        }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("binds a DPoP session's RPC socket ticket to its proof key", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const key = makeDpopKey();
        const other = makeDpopKey();
        const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        const session = yield* sessions.verify(exchanged.access_token);
        const host = "192.168.1.50:3773";
        const socketUrl = `http://${host}/ws`;
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const upgrade = (ticket: string, use: "rpc" | "media", proof?: string) =>
          serverAuth.authenticateWebSocketUpgrade(
            {
              method: "GET",
              url: `/ws?orchestrationProtocol=2&wsTicket=${ticket}${proof ? `&dpop=${proof}` : ""}`,
              cookies: {},
              headers: { host },
            } as never,
            use,
          );

        const rpc = yield* serverAuth.issueWebSocketTicket(session, { use: "rpc" });
        const bare = yield* Effect.flip(upgrade(Redacted.value(rpc.ticket), "rpc"));
        expect(bare._tag).toBe("ServerAuthInvalidCredentialError");
        const signed = yield* upgrade(
          Redacted.value(rpc.ticket),
          "rpc",
          key.sign({ method: "GET", url: socketUrl, token: Redacted.value(rpc.ticket), iat }),
        );
        expect(signed.sessionId).toBe(session.sessionId);

        const wrongKey = yield* Effect.flip(
          upgrade(
            Redacted.value(rpc.ticket),
            "rpc",
            other.sign({ method: "GET", url: socketUrl, token: Redacted.value(rpc.ticket), iat }),
          ),
        );
        expect(wrongKey._tag).toBe("ServerAuthInvalidCredentialError");
        const onMedia = yield* Effect.flip(
          upgrade(
            Redacted.value(rpc.ticket),
            "media",
            key.sign({ method: "GET", url: socketUrl, token: Redacted.value(rpc.ticket), iat }),
          ),
        );
        expect(onMedia._tag).toBe("ServerAuthInvalidCredentialError");

        const media = yield* serverAuth.issueWebSocketTicket(session, { use: "media" });
        expect((yield* upgrade(Redacted.value(media.ticket), "media")).sessionId).toBe(
          session.sessionId,
        );
        const mediaOnRpc = yield* Effect.flip(upgrade(Redacted.value(media.ticket), "rpc"));
        expect(mediaOnRpc._tag).toBe("ServerAuthInvalidCredentialError");

        // Clients that predate ticket binding still connect with the unbound ticket they mint.
        const legacy = yield* serverAuth.issueWebSocketTicket(session);
        expect((yield* upgrade(Redacted.value(legacy.ticket), "rpc")).sessionId).toBe(
          session.sessionId,
        );
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect.each(["DPoP"])("accepts %s for a proof-bound HTTP request", (scheme) =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const key = makeDpopKey();
        const { access_token: token } = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const request = {
          method: "GET",
          url: "/api/auth/session",
          cookies: {},
          headers: {
            host: "192.168.1.50:3773",
            authorization: `${scheme} ${token}`,
            dpop: key.sign({
              method: "GET",
              url: "http://192.168.1.50:3773/api/auth/session",
              token,
              iat,
            }),
          },
        } as never;
        expect((yield* serverAuth.authenticateHttpRequest(request)).sessionId).toBeTypeOf("string");
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect("rejects a replayed proof on a bound RPC socket ticket", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const key = makeDpopKey();
        const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        const session = yield* sessions.verify(exchanged.access_token);
        const rpc = yield* serverAuth.issueWebSocketTicket(session, { use: "rpc" });
        const request = {
          method: "GET",
          url: `/ws?wsTicket=${Redacted.value(rpc.ticket)}&dpop=${key.sign({
            method: "GET",
            url: "http://192.168.1.50:3773/ws",
            token: Redacted.value(rpc.ticket),
            iat: Math.floor((yield* DateTime.now).epochMilliseconds / 1_000),
          })}`,
          cookies: {},
          headers: { host: "192.168.1.50:3773" },
        } as never;

        yield* serverAuth.authenticateWebSocketUpgrade(request, "rpc");
        const replayed = yield* Effect.flip(
          serverAuth.authenticateWebSocketUpgrade(request, "rpc"),
        );
        expect(replayed._tag).toBe("ServerAuthInvalidCredentialError");
        if (replayed._tag === "ServerAuthInvalidCredentialError") {
          expect(replayed.dpopFailureReason).toBe("replay");
        }
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect("issues a verifiable websocket ticket for an open-access session", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const request = (ticket: string) =>
          ({
            method: "GET",
            url: `/ws?wsTicket=${ticket}`,
            cookies: {},
            headers: { host: "localhost:13773" },
          }) as never;
        const ticket = yield* serverAuth.issueWebSocketTicket(EnvironmentAuth.openAccessSession, {
          use: "rpc",
        });
        const token = Redacted.value(ticket.ticket);
        const session = yield* serverAuth.authenticateWebSocketUpgrade(request(token), "rpc");
        expect(session).toMatchObject({
          sessionId: EnvironmentAuth.OPEN_ACCESS_SESSION_ID,
          subject: "open-access",
          method: "browser-session-cookie",
          scopes: [...AuthStandardClientScopes],
        });

        const wrongUse = yield* serverAuth
          .authenticateWebSocketUpgrade(request(token), "media")
          .pipe(Effect.flip);
        expect(wrongUse._tag).toBe("ServerAuthInvalidCredentialError");

        const mediaTicket = yield* serverAuth.issueWebSocketTicket(
          EnvironmentAuth.openAccessSession,
          { use: "media" },
        );
        const mediaToken = Redacted.value(mediaTicket.ticket);
        expect(
          (yield* serverAuth.authenticateWebSocketUpgrade(request(mediaToken), "media")).sessionId,
        ).toBe(EnvironmentAuth.OPEN_ACCESS_SESSION_ID);
        const mediaOnRpc = yield* serverAuth
          .authenticateWebSocketUpgrade(request(mediaToken), "rpc")
          .pipe(Effect.flip);
        expect(mediaOnRpc._tag).toBe("ServerAuthInvalidCredentialError");

        yield* TestClock.adjust("6 minutes");
        const expired = yield* serverAuth
          .authenticateWebSocketUpgrade(request(token), "rpc")
          .pipe(Effect.flip);
        expect(expired._tag).toBe("ServerAuthInvalidCredentialError");
        expect(
          yield* serverAuth.listClientSessions(EnvironmentAuth.OPEN_ACCESS_SESSION_ID),
        ).toEqual([]);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect(
      "still rejects an invalid wsTicket and explicit DPoP header without credentials",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const invalidTicketRequest = {
            method: "GET",
            url: "/ws?wsTicket=not-a-valid-ticket",
            cookies: {},
            headers: { host: "localhost:13773" },
          } as never;
          const ticketError = yield* serverAuth
            .authenticateWebSocketUpgrade(invalidTicketRequest, "rpc")
            .pipe(Effect.flip);
          expect(ticketError._tag).toBe("ServerAuthInvalidCredentialError");

          const dpopHeaderOnly = {
            method: "GET",
            url: "/api/auth/session",
            cookies: {},
            headers: { host: "localhost:13773", dpop: "not-a-proof" },
          } as never;
          expect((yield* serverAuth.getSessionState(dpopHeaderOnly)).authenticated).toBe(false);
          const dpopError = yield* serverAuth
            .authenticateHttpRequest(dpopHeaderOnly)
            .pipe(Effect.flip);
          expect(dpopError._tag).toBe("ServerAuthMissingCredentialError");
        }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    const loopbackHostnameArb = fc.constantFrom(
      "localhost",
      "LOCALHOST",
      "127.0.0.1",
      "127.42.0.9",
      "[::1]",
    );
    const portArb = fc.option(fc.integer({ min: 1024, max: 65_535 }), { nil: undefined });
    const loopbackHostArb = fc.oneof(
      fc.record({ hostname: loopbackHostnameArb, port: portArb }).map(({ hostname, port }) => ({
        host: port === undefined ? hostname : `${hostname}:${port}`,
        origin: `http://${hostname}${port === undefined ? "" : `:${port}`}`,
      })),
      fc.constant({ host: "::1", origin: undefined }),
    );
    const nonLoopbackHostArb = fc.oneof(
      fc
        .tuple(
          fc.constantFrom(192, 10),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 1, max: 65_535 }),
        )
        .map(([first, second, third, port]) => ({
          host: `${first}.${second}.${third}.23:${port}`,
          origin: `http://${first}.${second}.${third}.23:${port}`,
        })),
      fc
        .tuple(
          fc.constantFrom("box.example.ts.net", "t3code.dev", "app.t4.codes", "203.0.113.7"),
          fc.integer({ min: 1, max: 65_535 }),
        )
        .map(([hostname, port]) => ({
          host: `${hostname}:${port}`,
          origin: `http://${hostname}:${port}`,
        })),
    );
    const maliciousOriginArb = fc.oneof(
      fc.constant("null"),
      fc.constant("http://localhost:1"),
      fc.constant("http://127.0.0.1:1"),
      fc.constant("http://192.168.1.50:8080"),
      fc
        .stringMatching(/^[a-z0-9-]{1,20}$/u)
        .filter((label) => label !== "localhost")
        .map((label) => `https://${label}.evil.example`),
    );
    const proxyHeaderArb = fc.oneof(
      fc.record({ "cf-ray": fc.stringMatching(/^[a-f0-9]{1,16}-SJC$/u) }),
      fc.record({ "x-forwarded-for": fc.stringMatching(/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u) }),
      fc.record({ forwarded: fc.constant("for=203.0.113.7;proto=https") }),
      fc.record({ "x-real-ip": fc.constant("203.0.113.7") }),
      fc.record({ "cf-connecting-ip": fc.constant("198.51.100.23") }),
    );
    const nonLoopbackPeerIpArb = fc
      .tuple(
        fc.oneof(
          fc
            .tuple(
              fc.constantFrom(192, 10),
              fc.integer({ min: 0, max: 255 }),
              fc.integer({ min: 0, max: 255 }),
              fc.integer({ min: 1, max: 254 }),
            )
            .map(([first, second, third, fourth]) => `${first}.${second}.${third}.${fourth}`),
          fc.constantFrom("203.0.113.7", "198.51.100.23"),
        ),
        fc.boolean(),
      )
      .map(([ip, mapped]) => (mapped ? `::ffff:${ip}` : ip));

    it.effect("grants open access to every same-origin loopback credential-free request", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const hostArb = loopbackHostArb;
        const useArb = fc.constantFrom("rpc" as const, "media" as const);
        let checked = 0;
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(
              hostArb,
              useArb,
              fc.option(fc.constant(true), { nil: undefined }),
              async (host, use, withOrigin) => {
                const requestBase = {
                  method: "GET",
                  url: "/api/auth/session",
                  cookies: {},
                  headers: {
                    host: host.host,
                    ...(withOrigin && host.origin !== undefined ? { origin: host.origin } : {}),
                  },
                };
                const request = requestBase as never;

                const state = await runEffect(serverAuth.getSessionState(request));
                expect(state.authenticated).toBe(true);
                expect(state.sessionId).toBe(EnvironmentAuth.OPEN_ACCESS_SESSION_ID);
                expect(state.permissions).toEqual([...AuthStandardClientScopes]);

                const httpSession = await runEffect(serverAuth.authenticateHttpRequest(request));
                expect(httpSession.sessionId).toBe(EnvironmentAuth.OPEN_ACCESS_SESSION_ID);
                expect(httpSession.scopes).toEqual([...AuthStandardClientScopes]);

                const upgrade = await runEffect(
                  serverAuth.authenticateWebSocketUpgrade(
                    { ...requestBase, url: "/ws" } as never,
                    use,
                  ),
                );
                expect(upgrade.sessionId).toBe(EnvironmentAuth.OPEN_ACCESS_SESSION_ID);
                expect(upgrade.scopes).toEqual([...AuthStandardClientScopes]);
                checked += 1;
              },
            ),
            { numRuns: 250, seed: 0x6c6f_6f70 },
          ),
        );
        expect(checked).toBe(250);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect("rejects non-loopback TCP peers even with a forged loopback or missing Host", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sourceArb = fc.oneof(
          fc.record({ socket: fc.record({ remoteAddress: nonLoopbackPeerIpArb }) }),
          fc.record({ remoteAddress: nonLoopbackPeerIpArb }),
        );
        let checked = 0;
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(
              sourceArb,
              loopbackHostArb,
              fc.boolean(),
              fc.constantFrom("rpc" as const, "media" as const),
              async (source, host, withHost, use) => {
                const requestBase = {
                  method: "GET",
                  url: "/api/auth/session",
                  cookies: {},
                  headers: withHost
                    ? {
                        host: host.host,
                        ...(host.origin === undefined ? {} : { origin: host.origin }),
                      }
                    : {},
                  source,
                };
                const request = requestBase as never;

                expect((await runEffect(serverAuth.getSessionState(request))).authenticated).toBe(
                  false,
                );
                const failure = await runEffect(
                  serverAuth.authenticateHttpRequest(request).pipe(Effect.flip),
                );
                expect(failure._tag).toBe("ServerAuthMissingCredentialError");
                const upgradeFailure = await runEffect(
                  serverAuth
                    .authenticateWebSocketUpgrade({ ...requestBase, url: "/ws" } as never, use)
                    .pipe(Effect.flip),
                );
                expect(upgradeFailure._tag).toBe("ServerAuthMissingCredentialError");
                checked += 1;
              },
            ),
            { numRuns: 250, seed: 0x7065_6572 },
          ),
        );
        expect(checked).toBe(250);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect("rejects non-loopback peer addresses with a forged loopback Host", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const samples = [
          {
            source: { socket: { remoteAddress: "192.168.1.99" } },
            headers: { host: "127.0.0.1:5733" },
          },
          {
            source: { remoteAddress: "10.0.0.7" },
            headers: { host: "localhost:5733", origin: "http://localhost:5733" },
          },
          {
            source: { socket: { remoteAddress: "::ffff:192.168.1.99" } },
            headers: { host: "127.0.0.1:5733" },
          },
          { source: { remoteAddress: "::ffff:10.0.0.7" }, headers: {} },
        ];
        for (const sample of samples) {
          const request = {
            method: "GET",
            url: "/api/auth/session",
            cookies: {},
            ...sample,
          } as never;
          expect((yield* serverAuth.getSessionState(request)).authenticated).toBe(false);
          const failure = yield* serverAuth.authenticateHttpRequest(request).pipe(Effect.flip);
          expect(failure._tag).toBe("ServerAuthMissingCredentialError");
          const upgradeFailure = yield* serverAuth
            .authenticateWebSocketUpgrade({ ...sample, url: "/ws", cookies: {} } as never, "rpc")
            .pipe(Effect.flip);
          expect(upgradeFailure._tag).toBe("ServerAuthMissingCredentialError");
        }
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect("requires a loopback peer for open access under remote-reachable policy", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const requestFor = (source: unknown) =>
          ({
            method: "GET",
            url: "/api/auth/session",
            cookies: {},
            headers: { host: "127.0.0.1:5733", origin: "http://127.0.0.1:5733" },
            ...(source === undefined ? {} : { source }),
          }) as never;
        expect((yield* serverAuth.getSessionState(requestFor(undefined))).authenticated).toBe(
          false,
        );
        expect(
          (yield* serverAuth.authenticateHttpRequest(requestFor(undefined)).pipe(Effect.flip))._tag,
        ).toBe("ServerAuthMissingCredentialError");
        expect(
          (yield* serverAuth.authenticateHttpRequest(requestFor({})).pipe(Effect.flip))._tag,
        ).toBe("ServerAuthMissingCredentialError");
        expect(
          (yield* serverAuth.authenticateHttpRequest(requestFor({ socket: {} })).pipe(Effect.flip))
            ._tag,
        ).toBe("ServerAuthMissingCredentialError");

        let checked = 0;
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(
              fc.constantFrom(
                "missing" as const,
                "empty" as const,
                "socket-missing" as const,
                "ipv4" as const,
                "mapped-ipv4" as const,
                "ipv6" as const,
              ),
              async (kind) => {
                const source =
                  kind === "missing"
                    ? undefined
                    : kind === "empty"
                      ? {}
                      : kind === "socket-missing"
                        ? { socket: {} }
                        : kind === "ipv4"
                          ? { remoteAddress: "127.0.0.1" }
                          : kind === "mapped-ipv4"
                            ? { socket: { remoteAddress: "::ffff:127.0.0.1" } }
                            : { remoteAddress: "::1" };
                const request = requestFor(source);
                if (
                  source === undefined ||
                  ((source as { remoteAddress?: unknown }).remoteAddress === undefined &&
                    (source as { socket?: { remoteAddress?: unknown } }).socket?.remoteAddress ===
                      undefined)
                ) {
                  expect((await runEffect(serverAuth.getSessionState(request))).authenticated).toBe(
                    false,
                  );
                  const failure = await runEffect(
                    serverAuth.authenticateHttpRequest(request).pipe(Effect.flip),
                  );
                  expect(failure._tag).toBe("ServerAuthMissingCredentialError");
                } else {
                  const session = await runEffect(serverAuth.authenticateHttpRequest(request));
                  expect(session.sessionId).toBe(EnvironmentAuth.OPEN_ACCESS_SESSION_ID);
                }
                checked += 1;
              },
            ),
            { numRuns: 250, seed: 0x7265_6d70 },
          ),
        );
        expect(checked).toBe(250);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("rejects missing Host under remote-reachable policy", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const directRequest = {
          method: "GET",
          url: "/api/auth/session",
          cookies: {},
          headers: {},
        } as never;
        const directFailure = yield* serverAuth
          .authenticateHttpRequest(directRequest)
          .pipe(Effect.flip);
        expect(directFailure._tag).toBe("ServerAuthMissingCredentialError");

        const peerArb = fc.constantFrom("127.0.0.1", "::ffff:127.0.0.1", "::1");
        const sourceArb = fc.oneof(
          fc.constant(undefined),
          fc.record({ socket: fc.record({ remoteAddress: peerArb }) }),
          fc.record({ remoteAddress: peerArb }),
        );
        let checked = 0;
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(
              sourceArb,
              fc.constantFrom("rpc" as const, "media" as const),
              async (source, use) => {
                const requestBase = {
                  method: "GET",
                  url: "/api/auth/session",
                  cookies: {},
                  headers: {},
                  ...(source === undefined ? {} : { source }),
                };
                const request = requestBase as never;
                expect((await runEffect(serverAuth.getSessionState(request))).authenticated).toBe(
                  false,
                );
                const failure = await runEffect(
                  serverAuth.authenticateHttpRequest(request).pipe(Effect.flip),
                );
                expect(failure._tag).toBe("ServerAuthMissingCredentialError");
                const upgradeFailure = await runEffect(
                  serverAuth
                    .authenticateWebSocketUpgrade({ ...requestBase, url: "/ws" } as never, use)
                    .pipe(Effect.flip),
                );
                expect(upgradeFailure._tag).toBe("ServerAuthMissingCredentialError");
                checked += 1;
              },
            ),
            { numRuns: 250, seed: 0x7265_6d6f },
          ),
        );
        expect(checked).toBe(250);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("rejects non-Request loopback approval sources with a non-loopback Host", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const directRequest = {
          method: "POST",
          url: "/oauth/mcp/approval",
          originalUrl: "http://127.0.0.1/oauth/mcp/approval",
          cookies: {},
          headers: { host: "box.example.ts.net" },
          source: {},
        } as never;
        const directFailure = yield* serverAuth
          .authenticateHttpRequest(directRequest)
          .pipe(Effect.flip);
        expect(directFailure._tag).toBe("ServerAuthMissingCredentialError");

        const sourceArb = fc.oneof(
          fc.constant({}),
          fc.record({ socket: fc.record({}) }),
          fc.record({ socket: fc.record({ remoteAddress: fc.constant("127.0.0.1") }) }),
          fc.record({ remoteAddress: fc.constant("::ffff:127.0.0.1") }),
        );
        let checked = 0;
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(
              nonLoopbackHostArb,
              sourceArb,
              fc.constantFrom("GET" as const, "POST" as const),
              async (host, source, method) => {
                const requestBase = {
                  method,
                  url: "/oauth/mcp/approval",
                  originalUrl: "http://127.0.0.1/oauth/mcp/approval",
                  cookies: {},
                  headers: { host: host.host },
                  source,
                };
                const request = requestBase as never;
                expect((await runEffect(serverAuth.getSessionState(request))).authenticated).toBe(
                  false,
                );
                const failure = await runEffect(
                  serverAuth.authenticateHttpRequest(request).pipe(Effect.flip),
                );
                expect(failure._tag).toBe("ServerAuthMissingCredentialError");
                checked += 1;
              },
            ),
            { numRuns: 250, seed: 0x6170_7072 },
          ),
        );
        expect(checked).toBe(250);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect("grants open access to IPv4-mapped loopback TCP peers", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const loopbackPeerArb = fc.constantFrom(
          "::ffff:127.0.0.1",
          "::FFFF:127.0.0.1",
          "127.0.0.1",
          "::1",
        );
        const sourceArb = fc.oneof(
          fc.record({ socket: fc.record({ remoteAddress: loopbackPeerArb }) }),
          fc.record({ remoteAddress: loopbackPeerArb }),
        );
        let checked = 0;
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(
              loopbackHostArb,
              sourceArb,
              fc.constantFrom("rpc" as const, "media" as const),
              async (host, source, use) => {
                const requestBase = {
                  method: "GET",
                  url: "/api/auth/session",
                  cookies: {},
                  headers: {
                    host: host.host,
                    ...(host.origin === undefined ? {} : { origin: host.origin }),
                  },
                  source,
                };
                const request = requestBase as never;
                const session = await runEffect(serverAuth.authenticateHttpRequest(request));
                expect(session.sessionId).toBe(EnvironmentAuth.OPEN_ACCESS_SESSION_ID);
                const upgrade = await runEffect(
                  serverAuth.authenticateWebSocketUpgrade(
                    { ...requestBase, url: "/ws" } as never,
                    use,
                  ),
                );
                expect(upgrade.sessionId).toBe(EnvironmentAuth.OPEN_ACCESS_SESSION_ID);
                checked += 1;
              },
            ),
            { numRuns: 250, seed: 0x6d61_7070 },
          ),
        );
        expect(checked).toBe(250);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect("accepts ::ffff:127.0.0.1 loopback peers and rejects new proxy headers", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const loopbackBase = {
          method: "GET",
          url: "/api/auth/session",
          cookies: {},
          headers: { host: "127.0.0.1:5733", origin: "http://127.0.0.1:5733" },
          source: { socket: { remoteAddress: "::ffff:127.0.0.1" } },
        };
        const loopbackRequest = loopbackBase as never;
        expect((yield* serverAuth.authenticateHttpRequest(loopbackRequest)).sessionId).toBe(
          EnvironmentAuth.OPEN_ACCESS_SESSION_ID,
        );
        const loopbackViaSource = {
          ...loopbackBase,
          source: { remoteAddress: "::ffff:127.0.0.1" },
        } as never;
        expect((yield* serverAuth.authenticateHttpRequest(loopbackViaSource)).sessionId).toBe(
          EnvironmentAuth.OPEN_ACCESS_SESSION_ID,
        );

        for (const header of ["x-real-ip", "cf-connecting-ip"] as const) {
          const requestBase = {
            method: "GET",
            url: "/api/auth/session",
            cookies: {},
            headers: { host: "127.0.0.1:5733", [header]: "203.0.113.7" },
          };
          const request = requestBase as never;
          const failure = yield* serverAuth.authenticateHttpRequest(request).pipe(Effect.flip);
          expect(failure._tag).toBe("ServerAuthMissingCredentialError");
          const upgradeFailure = yield* serverAuth
            .authenticateWebSocketUpgrade({ ...requestBase, url: "/ws" } as never, "rpc")
            .pipe(Effect.flip);
          expect(upgradeFailure._tag).toBe("ServerAuthMissingCredentialError");
        }
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect("rejects every malicious cross-origin request for HTTP and socket upgrades", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const pairing = yield* serverAuth.issuePairingCredential({
          scopes: ["orchestration:read"],
        });
        const exchanged = yield* serverAuth.createBrowserSession(
          pairing.credential,
          requestMetadata,
        );
        let checked = 0;
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(
              loopbackHostArb,
              maliciousOriginArb,
              fc.boolean(),
              async (host, origin, withCookie) => {
                const requestBase = {
                  method: "GET",
                  url: "/api/auth/session",
                  cookies: withCookie ? { [sessions.cookieName]: exchanged.sessionToken } : {},
                  headers: { host: host.host, origin },
                };
                const request = requestBase as never;

                const state = await runEffect(serverAuth.getSessionState(request));
                expect(state.authenticated).toBe(false);
                const failure = await runEffect(
                  serverAuth.authenticateHttpRequest(request).pipe(Effect.flip),
                );
                expect(failure._tag).toBe("ServerAuthInvalidCredentialError");
                const upgradeFailure = await runEffect(
                  serverAuth
                    .authenticateWebSocketUpgrade({ ...requestBase, url: "/ws" } as never, "rpc")
                    .pipe(Effect.flip),
                );
                expect(upgradeFailure._tag).toBe("ServerAuthInvalidCredentialError");
                checked += 1;
              },
            ),
            { numRuns: 250, seed: 0x6f72_6967 },
          ),
        );
        expect(checked).toBe(250);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect("rejects open access for every non-loopback Host", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        let checked = 0;
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(nonLoopbackHostArb, fc.boolean(), async (host, withOrigin) => {
              const requestBase = {
                method: "GET",
                url: "/api/auth/session",
                cookies: {},
                headers: {
                  host: host.host,
                  ...(withOrigin ? { origin: host.origin } : {}),
                },
              };
              const request = requestBase as never;

              const state = await runEffect(serverAuth.getSessionState(request));
              expect(state.authenticated).toBe(false);
              const failure = await runEffect(
                serverAuth.authenticateHttpRequest(request).pipe(Effect.flip),
              );
              expect([
                "ServerAuthMissingCredentialError",
                "ServerAuthInvalidCredentialError",
              ]).toContain(failure._tag);
              const upgradeFailure = await runEffect(
                serverAuth
                  .authenticateWebSocketUpgrade({ ...requestBase, url: "/ws" } as never, "rpc")
                  .pipe(Effect.flip),
              );
              expect(upgradeFailure._tag).toBe("ServerAuthMissingCredentialError");
              checked += 1;
            }),
            { numRuns: 250, seed: 0x686f_7374 },
          ),
        );
        expect(checked).toBe(250);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect("rejects open access when a proxy or tunnel header is present", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        let checked = 0;
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(loopbackHostArb, proxyHeaderArb, async (host, proxyHeaders) => {
              const requestBase = {
                method: "GET",
                url: "/api/auth/session",
                cookies: {},
                headers: { host: host.host, ...proxyHeaders },
              };
              const request = requestBase as never;

              const state = await runEffect(serverAuth.getSessionState(request));
              expect(state.authenticated).toBe(false);
              const failure = await runEffect(
                serverAuth.authenticateHttpRequest(request).pipe(Effect.flip),
              );
              expect(failure._tag).toBe("ServerAuthMissingCredentialError");
              const upgradeFailure = await runEffect(
                serverAuth
                  .authenticateWebSocketUpgrade({ ...requestBase, url: "/ws" } as never, "rpc")
                  .pipe(Effect.flip),
              );
              expect(upgradeFailure._tag).toBe("ServerAuthMissingCredentialError");
              checked += 1;
            }),
            { numRuns: 250, seed: 0x7072_6f78 },
          ),
        );
        expect(checked).toBe(250);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect("rejects every revoked local cookie without falling back to open access", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const pairing = yield* serverAuth.issuePairingCredential();
        const exchanged = yield* serverAuth.createBrowserSession(
          pairing.credential,
          requestMetadata,
        );
        const verified = yield* sessions.verify(exchanged.sessionToken);
        yield* serverAuth.revokeSession(verified.sessionId);
        const clock = yield* Clock.Clock;
        const runWithClock = runEffectWithClock(clock);
        let checked = 0;
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(
              loopbackHostArb,
              fc.constantFrom("rpc" as const, "media" as const),
              async (host, use) => {
                const requestBase = {
                  method: "GET",
                  url: "/api/auth/session",
                  cookies: { [sessions.cookieName]: exchanged.sessionToken },
                  headers: {
                    host: host.host,
                    ...(host.origin === undefined ? {} : { origin: host.origin }),
                  },
                };
                const request = requestBase as never;

                const state = await runWithClock(serverAuth.getSessionState(request));
                expect(state.authenticated).toBe(false);
                const failure = await runWithClock(
                  serverAuth.authenticateHttpRequest(request).pipe(Effect.flip),
                );
                expect(failure).toMatchObject({
                  _tag: "ServerAuthInvalidCredentialError",
                  credentialFailureReason: "session_revoked",
                });
                const upgradeFailure = await runWithClock(
                  serverAuth
                    .authenticateWebSocketUpgrade({ ...requestBase, url: "/ws" } as never, use)
                    .pipe(Effect.flip),
                );
                expect(upgradeFailure).toMatchObject({
                  _tag: "ServerAuthInvalidCredentialError",
                  credentialFailureReason: "session_revoked",
                });
                checked += 1;
              },
            ),
            { numRuns: 250, seed: 0x7265_766f },
          ),
        );
        expect(checked).toBe(250);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect("falls back to local open access only for an expired local cookie", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const pairing = yield* serverAuth.issuePairingCredential();
        const exchanged = yield* serverAuth.createBrowserSession(
          pairing.credential,
          requestMetadata,
        );
        yield* TestClock.adjust("31 days");
        const localBase = {
          method: "GET",
          url: "/api/auth/session",
          cookies: { [sessions.cookieName]: exchanged.sessionToken },
          headers: { host: "localhost:13773", origin: "http://localhost:13773" },
        };
        const localRequest = localBase as never;
        expect((yield* serverAuth.authenticateHttpRequest(localRequest)).sessionId).toBe(
          EnvironmentAuth.OPEN_ACCESS_SESSION_ID,
        );
        expect(
          (yield* serverAuth.authenticateWebSocketUpgrade(
            { ...localBase, url: "/ws" } as never,
            "rpc",
          )).sessionId,
        ).toBe(EnvironmentAuth.OPEN_ACCESS_SESSION_ID);
        const remoteRequest = {
          ...localBase,
          headers: { host: "192.168.1.50:13773", origin: "http://192.168.1.50:13773" },
        } as never;
        const remoteFailure = yield* serverAuth
          .authenticateHttpRequest(remoteRequest)
          .pipe(Effect.flip);
        expect(remoteFailure).toMatchObject({
          _tag: "ServerAuthInvalidCredentialError",
          credentialFailureReason: "session_expired",
        });
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect("preserves a narrow cookie session's scopes on HTTP and socket upgrades", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const pairing = yield* serverAuth.issuePairingCredential({
          scopes: ["orchestration:read"],
        });
        const exchanged = yield* serverAuth.createBrowserSession(
          pairing.credential,
          requestMetadata,
        );
        const sessionId = (yield* sessions.verify(exchanged.sessionToken)).sessionId;
        const clock = yield* Clock.Clock;
        const runWithClock = runEffectWithClock(clock);
        let checked = 0;
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(
              loopbackHostArb,
              fc.constantFrom("rpc" as const, "media" as const),
              async (host, use) => {
                const requestBase = {
                  method: "GET",
                  url: "/api/auth/session",
                  cookies: { [sessions.cookieName]: exchanged.sessionToken },
                  headers: {
                    host: host.host,
                    ...(host.origin === undefined ? {} : { origin: host.origin }),
                  },
                };
                const request = requestBase as never;

                const state = await runWithClock(serverAuth.getSessionState(request));
                expect(state.authenticated).toBe(true);
                expect(state.sessionId).toBe(sessionId);
                expect(state.permissions).toEqual(["orchestration:read"]);

                const httpSession = await runWithClock(serverAuth.authenticateHttpRequest(request));
                expect(httpSession.sessionId).toBe(sessionId);
                expect(httpSession.scopes).toEqual(["orchestration:read"]);
                const upgrade = await runWithClock(
                  serverAuth.authenticateWebSocketUpgrade(
                    { ...requestBase, url: "/ws" } as never,
                    use,
                  ),
                );
                expect(upgrade.sessionId).toBe(sessionId);
                expect(upgrade.scopes).toEqual(["orchestration:read"]);
                checked += 1;
              },
            ),
            { numRuns: 250, seed: 0x6e61_7272 },
          ),
        );
        expect(checked).toBe(250);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect("rejects every non-empty garbage Bearer token", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const garbage = fc.stringMatching(/^[A-Za-z0-9+/=._~-]{1,48}$/u);
        let checked = 0;
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(garbage, async (token) => {
              const request = makeBearerRequest(token);
              const state = await runEffect(serverAuth.getSessionState(request));
              expect(state.authenticated).toBe(false);
              const failure = await runEffect(
                serverAuth.authenticateHttpRequest(request).pipe(Effect.flip),
              );
              expect(failure._tag).toBe("ServerAuthInvalidCredentialError");
              const upgradeFailure = await runEffect(
                serverAuth
                  .authenticateWebSocketUpgrade({ ...request, url: "/ws" } as never, "rpc")
                  .pipe(Effect.flip),
              );
              expect(upgradeFailure._tag).toBe("ServerAuthInvalidCredentialError");
              checked += 1;
            }),
            { numRuns: 250, seed: 0x6265_6172 },
          ),
        );
        expect(checked).toBe(250);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );
  },
);
