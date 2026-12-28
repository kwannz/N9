import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AuthEnvironmentScope,
  AuthMcpClientAccess,
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
  mcpClientScopes,
} from "@n9tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SessionStore from "./SessionStore.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { base64UrlDecodeUtf8, base64UrlEncode, OPEN_ACCESS_SESSION_ID } from "./utils.ts";
import * as PayloadSigner from "./PayloadSigner.ts";

const layerServerConfig = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "n9-auth-session-test-" })));

const layerServerEnvironment = (environmentId: EnvironmentId) =>
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  });

const layerSessionStore = (
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
  environmentId = EnvironmentId.make("test-environment"),
) =>
  SessionStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerServerEnvironment(environmentId)),
    Layer.provide(layerServerConfig(overrides)),
  );

const relaySessionInput = {
  subject: "managed-relay-bootstrap",
  method: "dpop-access-token",
  proofKeyThumbprint: "relay-proof-key",
  ttl: Duration.hours(1),
  client: { label: "Relay desktop", deviceType: "desktop" },
} as const;

const makeDiskSessionStoreLayer = Effect.fn("makeDiskSessionStoreLayer")(function* (
  baseDir: string,
  token?: string,
) {
  const devUrl = new URL("http://127.0.0.1:5173");
  const paths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
    baseDirIsExplicit: true,
  });
  yield* ServerConfig.ensureServerDirectories(paths);
  const layerPersistence = SqlitePersistence.layerFromPath(paths.dbPath);
  return SessionStore.layer.pipe(
    Layer.provide(layerPersistence),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerServerEnvironment(EnvironmentId.make(baseDir))),
    Layer.provide(
      layerServerConfig({
        ...paths,
        baseDir,
        mode: "web",
        devUrl,
        ...(token === undefined ? {} : { devAuthToken: Redacted.make(token) }),
      }),
    ),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("SessionStore.layer", (it) => {
  it.effect.each(["revoke", "revokeAllExcept", "replace"] as const)(
    "invalidates every connection for a session on %s and leaves other sessions active",
    (operation) =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const owner = yield* sessions.issue({ subject: "owner" });
        const client = yield* sessions.issue(relaySessionInput);
        const ownerInvalidated = yield* Deferred.make<void>();
        yield* sessions
          .awaitInvalidation(owner.sessionId)
          .pipe(
            Effect.andThen(Deferred.succeed(ownerInvalidated, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
        const first = yield* sessions
          .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const second = yield* sessions
          .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        if (operation === "revoke") yield* sessions.revoke(client.sessionId);
        else if (operation === "revokeAllExcept") yield* sessions.revokeAllExcept(owner.sessionId);
        else yield* sessions.issue({ ...relaySessionInput, replaceSessionId: client.sessionId });
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(yield* Deferred.isDone(ownerInvalidated)).toBe(false);
        yield* sessions.awaitInvalidation(client.sessionId);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("expires a connected session at its credential deadline", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      yield* sessions.markConnected(client.sessionId);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Fiber.join(watcher);
      yield* sessions.awaitInvalidation(client.sessionId);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect.each([
    { name: "a renewal for the same key", renewal: {}, closesAtMinute: 119 },
    {
      name: "a renewal for the same key, on a media ticket",
      renewal: {},
      closesAtMinute: 119,
      ticket: "media",
    },
    {
      name: "a renewal for another key",
      renewal: { proofKeyThumbprint: "other-proof-key" },
      closesAtMinute: 60,
    },
    {
      name: "a renewal with fewer scopes",
      renewal: { scopes: ["orchestration:read"] as const },
      closesAtMinute: 60,
    },
    {
      name: "a renewal, until the original is revoked",
      renewal: {},
      closesAtMinute: 90,
      revoke: "original",
    },
    {
      name: "a renewal, until the renewal is revoked",
      renewal: {},
      closesAtMinute: 90,
      revoke: "renewal",
    },
  ] as const)("closes a DPoP socket at minute $closesAtMinute after $name", (testCase) =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      const invalidated = yield* Deferred.make<void>();
      // Media tickets carry no proof key, so their routes wait without one.
      const watched =
        "ticket" in testCase
          ? yield* sessions.verifyWebSocketToken(
              (yield* sessions.issueWebSocketToken(client.sessionId, { audience: "media" })).token,
            )
          : {
              sessionId: client.sessionId,
              proofKeyThumbprint: relaySessionInput.proofKeyThumbprint,
            };
      const watcher = yield* sessions
        .awaitInvalidation(watched.sessionId, watched.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      const renewal = yield* sessions.issue({ ...relaySessionInput, ...testCase.renewal });
      yield* TestClock.adjust(Duration.millis((testCase.closesAtMinute - 59) * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.millis(1));
      if ("revoke" in testCase) {
        yield* sessions.revoke(
          testCase.revoke === "original" ? client.sessionId : renewal.sessionId,
        );
      }
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps a socket on a session renewed in place until its moved deadline", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const renewable = { ttl: Duration.hours(1), renewalWindow: Duration.hours(2) };
      const client = yield* sessions.issue({ ...relaySessionInput, ...renewable });
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(90));
      yield* sessions.renew(client.token, {
        proofKeyThumbprint: relaySessionInput.proofKeyThumbprint,
        consumeProof: Effect.void,
        ...renewable,
      });
      yield* TestClock.adjust(Duration.millis(120 * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      expect(yield* sessions.isActive(client.sessionId)).toBe(true);
      yield* TestClock.adjust(Duration.millis(1));
      yield* Fiber.join(watcher);
      expect(yield* sessions.isActive(client.sessionId)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("closes a DPoP socket when an earlier renewal in its chain is revoked", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      const first = yield* sessions.issue(relaySessionInput);
      yield* TestClock.adjust(Duration.minutes(59));
      yield* sessions.issue(relaySessionInput);
      // Past the first renewal's expiry, so the socket now follows the second.
      yield* TestClock.adjust(Duration.minutes(2));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      expect(yield* sessions.isActive(client.sessionId)).toBe(true);
      yield* sessions.revoke(first.sessionId);
      yield* Fiber.join(watcher);
      expect(yield* sessions.isActive(first.sessionId)).toBe(false);
      yield* sessions.revokeByProofKey(relaySessionInput.proofKeyThumbprint);
      expect(yield* sessions.isActive(client.sessionId)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps a renewed DPoP socket when another socket on its expired session closes", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      yield* sessions.markConnected(client.sessionId);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      yield* sessions.issue(relaySessionInput);
      yield* TestClock.adjust(Duration.minutes(2));
      // An expired session that loses its last socket is reported as removed, not revoked.
      yield* sessions.markDisconnected(client.sessionId);
      yield* TestClock.adjust(Duration.millis(58 * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.millis(1));
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps reusable dev auth local across disk-backed stores and restarts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const token = "reusable-dev-auth-token-that-is-long-enough";
      const baseA = yield* fs.makeTempDirectoryScoped({ prefix: "n9-dev-auth-a-" });
      const baseB = yield* fs.makeTempDirectoryScoped({ prefix: "n9-dev-auth-b-" });
      const layerA = yield* makeDiskSessionStoreLayer(baseA, token);
      const fromA = yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        const local = yield* sessions.issue({ subject: "environment-a" });
        const ticket = yield* sessions.issueWebSocketToken(local.sessionId);
        yield* sessions.revoke(dev.sessionId);
        return { dev, local, ticket };
      }).pipe(Effect.provide(layerA), Effect.scoped);

      const layerB = yield* makeDiskSessionStoreLayer(baseB, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        expect(dev.sessionId).toBe(fromA.dev.sessionId);
        expect((yield* Effect.flip(sessions.verify(fromA.local.token)))._tag).toBe(
          "InvalidSessionTokenSignatureError",
        );
        expect((yield* Effect.flip(sessions.verifyWebSocketToken(fromA.ticket.token)))._tag).toBe(
          "InvalidWebSocketTokenSignatureError",
        );
      }).pipe(Effect.provide(layerB), Effect.scoped);

      const layerReopenedB = yield* makeDiskSessionStoreLayer(baseB, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        expect(dev.sessionId).toBe(fromA.dev.sessionId);
        const ticket = yield* sessions.issueWebSocketToken(dev.sessionId);
        expect((yield* sessions.verifyWebSocketToken(ticket.token)).sessionId).toBe(dev.sessionId);
      }).pipe(Effect.provide(layerReopenedB), Effect.scoped);

      const layerReopenedA = yield* makeDiskSessionStoreLayer(baseA, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        expect((yield* Effect.flip(sessions.verify(token)))._tag).toBe("SessionTokenRevokedError");
      }).pipe(Effect.provide(layerReopenedA), Effect.scoped);
    }),
  );

  it.effect("refuses a renewal when a revoke lands after the expiry update", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const renewable = { ttl: Duration.hours(1), renewalWindow: Duration.days(2) };
      const issued = yield* sessions.issue({ ...relaySessionInput, ...renewable });
      yield* sql`
        CREATE TRIGGER revoke_after_extend
        AFTER UPDATE OF expires_at ON auth_sessions
        BEGIN
          UPDATE auth_sessions SET revoked_at = '2026-01-01T00:00:00.000Z'
          WHERE session_id = NEW.session_id;
        END
      `;
      const result = yield* sessions
        .renew(issued.token, {
          proofKeyThumbprint: relaySessionInput.proofKeyThumbprint,
          consumeProof: Effect.void,
          ...renewable,
        })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("SessionTokenRevokedError");
      }
      expect(yield* sessions.listActive()).toEqual([]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerSessionStore(), SqlitePersistence.layerMemory, TestClock.layer()),
      ),
    ),
  );

  it.effect("whatever a client could read of webhook addresses is dead once it is revoked", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const scenario = fc.record({
        clients: fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("link" as const),
              access: fc.constantFrom(...AuthMcpClientAccess.literals),
            }),
            fc.record({
              kind: fc.constant("device" as const),
              scopes: fc.constantFrom<ReadonlyArray<AuthEnvironmentScope>>(
                AuthStandardClientScopes,
                ["orchestration:read", "orchestration:operate"],
                ["orchestration:read", "terminal:operate"],
                ["orchestration:read"],
                ["orchestration:read", "filesystem:read", "terminal:read", "access:read"],
              ),
            }),
          ),
          { minLength: 1, maxLength: 4 },
        ),
        hooks: fc.integer({ min: 0, max: 2 }),
        /** A `maker` that is no link is the user here. */
        tasks: fc.array(fc.record({ maker: fc.nat(4), adopted: fc.boolean() }), { maxLength: 3 }),
        ends: fc.array(
          fc.record({
            how: fc.constantFrom("revoke", "leave", "narrow", "same", "others", "own command"),
            client: fc.nat(3),
          }),
          { minLength: 1, maxLength: 4 },
        ),
      });
      const seen = { died: 0, kept: 0, tasks: 0, devices: 0, paired: 0 };
      const check = Effect.fnUntraced(function* (
        plan: typeof scenario extends fc.Arbitrary<infer S> ? S : never,
      ) {
        yield* sql`DELETE FROM workflow_hooks`;
        yield* sql`DELETE FROM scheduled_tasks`;
        yield* sql`DELETE FROM trigger_address_changes`;
        yield* sql`DELETE FROM auth_sessions`;
        const connect = (
          client: (typeof plan.clients)[number],
          label: string,
          replaceSessionId?: AuthSessionId,
        ) =>
          sessions.issue({
            ...(client.kind === "link"
              ? {
                  subject: "mcp-client",
                  method: "bearer-access-token" as const,
                  scopes: mcpClientScopes(client.access),
                }
              : { method: "browser-session-cookie" as const, scopes: client.scopes }),
            client: { label, deviceType: "bot" },
            ...(replaceSessionId === undefined ? {} : { replaceSessionId }),
          });
        const owner = yield* sessions.issue({ method: "browser-session-cookie" });
        const clients = yield* Effect.forEach(plan.clients, (client, index) =>
          Effect.map(connect(client, `client ${index}`), ({ sessionId }) => ({
            client,
            sessionId,
          })),
        );
        for (let hook = 0; hook < plan.hooks; hook++)
          yield* sql`INSERT INTO workflow_hooks (hook_id, token) VALUES (${`wf-${hook}`}, ${`first ${hook}`})`;
        for (const [index, { maker, adopted }] of plan.tasks.entries()) {
          const origin = clients[maker];
          const originJson =
            origin?.client.kind !== "link"
              ? null
              : JSON.stringify({
                  sessionId: origin.sessionId,
                  label: `client ${maker}`,
                  access: origin.client.access,
                  ...(adopted ? { adopted: 1 } : {}),
                });
          yield* sql`
            INSERT INTO scheduled_tasks (
              task_id, title, prompt, enabled, schedule_json, project_id,
              workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
              created_by, creation_source, created_at, updated_at, last_run_status, run_count,
              webhook_token, link_origin_json
            ) VALUES (
              ${`task-${index}`}, 'Task', 'Go', 1, '{"type":"webhook"}', 'p', '{}', '{}',
              'auto', 'default', 'agent', 'mcp', '2026', '2026', 'never', 0,
              ${`task token ${index}`}, ${originJson}
            )
          `;
        }
        const tokens = Effect.map(
          sql<{ readonly id: string; readonly token: string }>`
            SELECT hook_id AS id, token FROM workflow_hooks
            UNION ALL SELECT task_id AS id, webhook_token AS token FROM scheduled_tasks
          `,
          (rows) => new Map(rows.map(({ id, token }) => [id, token])),
        );
        const mayRead = (index: number, id: string) => {
          const { client } = clients[index]!;
          if (client.kind === "device")
            return client.scopes.some((scope) =>
              ["orchestration:operate", "terminal:operate", "access:write"].includes(scope),
            );
          return id.startsWith("wf-")
            ? client.access === "full-access"
            : plan.tasks[Number(id.slice("task-".length))]!.maker === index;
        };
        const live = new Set(clients.keys());
        const known = clients.map(() => new Set<string>());
        for (const { how: asked, client: picked } of plan.ends) {
          const before = yield* tokens;
          for (const index of live)
            for (const [id, token] of before) if (mayRead(index, id)) known[index]!.add(token);
          const index = picked % clients.length;
          const { client, sessionId } = clients[index]!;
          // Only a browser pairs again over the session its cookie proves.
          const how = asked === "same" && client.kind === "link" ? "leave" : asked;
          const ended = (how === "others" ? [...live] : [index]).filter((at) => live.has(at));
          if (how === "revoke") yield* sessions.revoke(sessionId);
          else if (how === "leave") yield* sessions.revoke(sessionId, { endedBy: "client" });
          else if (how === "others") yield* sessions.revokeAllExcept(owner.sessionId);
          else if (how === "own command") yield* sessions.revoke(sessionId, { endedBy: "process" });
          else if (how === "narrow")
            yield* connect(
              client.kind === "link"
                ? { kind: "link", access: "read-only" }
                : { kind: "device", scopes: ["orchestration:read"] },
              "narrower",
              sessionId,
            );
          else if (live.has(index)) {
            const again = yield* connect(client, `client ${index}`, sessionId);
            clients[index] = { client, sessionId: again.sessionId };
          }
          const keeps = how === "own command" || how === "same";
          const after = yield* tokens;
          for (const [id, token] of before) {
            const reader = keeps ? undefined : ended.find((at) => mayRead(at, id));
            expect(after.get(id) === token).toBe(reader === undefined);
            seen[reader === undefined ? "kept" : "died"] += 1;
            if (reader === undefined) continue;
            if (!id.startsWith("wf-")) seen.tasks += 1;
            if (clients[reader]!.client.kind === "device") seen.devices += 1;
            const [change] = yield* sql<{ readonly client_label: string; readonly reason: string }>`
              SELECT client_label, reason FROM trigger_address_changes WHERE id = ${id}
            `;
            expect(change?.reason).toBe(
              how === "leave" ? "left" : how === "narrow" ? "narrowed" : "revoked",
            );
            if (ended.length === 1) expect(change?.client_label).toBe(`client ${reader}`);
          }
          if (how === "same") {
            if (live.has(index)) seen.paired += 1;
            continue;
          }
          if (!keeps)
            for (const at of ended)
              for (const token of after.values()) expect(known[at]!.has(token)).toBe(false);
          for (const at of ended) live.delete(at);
        }
      });
      yield* Effect.forEach(fc.sample(scenario, { seed: 1801, numRuns: 250 }), check, {
        discard: true,
      });
      for (const count of Object.values(seen)) expect(count).toBeGreaterThan(20);

      // Were an address left as it was, the revocation would not stand either.
      const full = yield* sessions.issue({
        subject: "mcp-client",
        method: "bearer-access-token",
        scopes: mcpClientScopes("full-access"),
      });
      yield* sql`INSERT INTO workflow_hooks (hook_id, token) VALUES ('wf-stuck', 'stuck')`;
      yield* sql`
        CREATE TRIGGER stuck BEFORE UPDATE ON workflow_hooks WHEN OLD.token = 'stuck'
        BEGIN SELECT RAISE(ABORT, 'disk trouble'); END
      `;
      expect((yield* Effect.result(sessions.revoke(full.sessionId)))._tag).toBe("Failure");
      expect((yield* sessions.verify(full.token)).sessionId).toBe(full.sessionId);
    }).pipe(Effect.provide(Layer.mergeAll(layerSessionStore(), SqlitePersistence.layerMemory))),
  );

  it.effect("carries a runtime-mode ceiling only on sessions issued with one", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const capped = yield* sessions.issue({
        subject: "mcp-client",
        method: "bearer-access-token",
        runtimeModeCeiling: "auto",
      });
      const uncapped = yield* sessions.issue({ method: "bearer-access-token" });

      expect((yield* sessions.verify(capped.token)).runtimeModeCeiling).toBe("auto");
      expect((yield* sessions.verify(uncapped.token)).runtimeModeCeiling).toBeUndefined();
    }).pipe(Effect.provide(layerSessionStore())),
  );
  it.effect("takes scopes from the session record", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const legacyScopes = ["orchestration:read", "terminal:operate", "review:write"] as const;
      const issued = yield* sessions.issue({ subject: "one-time-token", scopes: legacyScopes });
      const [encodedPayload] = issued.token.split(".");
      const currentClaims = base64UrlDecodeUtf8(encodedPayload!);
      expect(currentClaims).toContain('"v":1');
      const signer = yield* PayloadSigner.fromSecret(
        yield* secrets.getOrCreateRandom("server-signing-key", 32),
      );
      const resign = (claims: string) => {
        const payload = base64UrlEncode(claims);
        return signer.sign(payload).pipe(Effect.map((signature) => `${payload}.${signature}`));
      };
      const legacyToken = yield* resign(currentClaims.replace('"v":1', '"v":2'));
      const editedToken = yield* resign(
        currentClaims.replace(/"scopes":\[[^\]]*\]/, '"scopes":["access:write"]'),
      );

      expect((yield* sessions.verify(issued.token)).scopes).toEqual(legacyScopes);
      expect((yield* sessions.verify(legacyToken)).scopes).toEqual(legacyScopes);
      expect((yield* sessions.verify(editedToken)).scopes).toEqual(legacyScopes);
    }).pipe(
      Effect.provide(
        SessionStore.layer.pipe(
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(layerServerEnvironment(EnvironmentId.make("test-environment"))),
          Layer.provide(layerServerConfig()),
        ),
      ),
    ),
  );

  it.effect("atomically replaces active sessions with the same subject and method", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const browser = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "browser-session-cookie",
      });
      const [firstBearer, secondBearer] = yield* Effect.all(
        [
          sessions.issue({
            subject: "desktop-bootstrap",
            method: "bearer-access-token",
            replaceActiveForSubjectAndMethod: true,
          }),
          sessions.issue({
            subject: "desktop-bootstrap",
            method: "bearer-access-token",
            replaceActiveForSubjectAndMethod: true,
          }),
        ],
        { concurrency: "unbounded" },
      );

      const active = yield* sessions.listActive();
      const bearerVerification = yield* Effect.all([
        sessions.verify(firstBearer.token).pipe(Effect.option),
        sessions.verify(secondBearer.token).pipe(Effect.option),
      ]);

      expect(active).toHaveLength(2);
      expect(active.find((entry) => entry.sessionId === browser.sessionId)).toBeDefined();
      expect(
        active.filter(
          (entry) =>
            entry.subject === "desktop-bootstrap" && entry.method === "bearer-access-token",
        ),
      ).toHaveLength(1);
      expect(bearerVerification.filter(Option.isSome)).toHaveLength(1);
    }).pipe(Effect.provide(layerSessionStore())),
  );

  it.effect("keeps the previous desktop session valid when replacement fails", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const previous = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
      });
      yield* sql`
        CREATE TRIGGER reject_auth_session_insert BEFORE INSERT ON auth_sessions
        BEGIN
          SELECT RAISE(ABORT, 'simulated insert failure');
        END
      `;

      const error = yield* sessions
        .issue({
          subject: "desktop-bootstrap",
          method: "bearer-access-token",
          replaceActiveForSubjectAndMethod: true,
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("SessionCredentialIssueError");
      expect((yield* sessions.verify(previous.token)).sessionId).toBe(previous.sessionId);
      expect((yield* sessions.listActive()).map((session) => session.sessionId)).toEqual([
        previous.sessionId,
      ]);
    }).pipe(Effect.provide(Layer.mergeAll(layerSessionStore(), SqlitePersistence.layerMemory))),
  );

  it.effect("keeps open-access sockets pending and out of session storage", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const invalidated = yield* Deferred.make<void>();
      yield* sessions
        .awaitInvalidation(OPEN_ACCESS_SESSION_ID)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      const changes = yield* Queue.unbounded<SessionStore.SessionCredentialChange>();
      yield* sessions.streamChanges.pipe(
        Stream.runForEach((change) => Queue.offer(changes, change)),
        Effect.forkScoped({ startImmediately: true }),
      );

      yield* sessions.markConnected(OPEN_ACCESS_SESSION_ID);
      yield* sessions.markDisconnected(OPEN_ACCESS_SESSION_ID);
      yield* sessions.markConnected(OPEN_ACCESS_SESSION_ID);
      yield* sessions.markDisconnected(OPEN_ACCESS_SESSION_ID);
      expect(yield* sessions.listActive()).toEqual([]);
      expect(yield* Deferred.isDone(invalidated)).toBe(false);

      yield* TestClock.adjust(Duration.days(365));
      expect(yield* sessions.listActive()).toEqual([]);
      expect(yield* Deferred.isDone(invalidated)).toBe(false);

      const sentinel = yield* sessions.issue({ subject: "sentinel" });
      const firstChange = yield* Queue.take(changes);
      expect(firstChange).toMatchObject({
        type: "clientUpserted",
        clientSession: { sessionId: sentinel.sessionId },
      });
      expect((yield* sessions.listActive()).map((entry) => entry.sessionId)).toEqual([
        sentinel.sessionId,
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("issues and verifies open-access websocket tickets without a session row", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const ticket = yield* sessions.issueWebSocketToken(OPEN_ACCESS_SESSION_ID, {
        audience: "rpc",
      });
      const verified = yield* sessions.verifyWebSocketToken(ticket.token);
      expect(verified).toMatchObject({
        sessionId: OPEN_ACCESS_SESSION_ID,
        subject: "open-access",
        method: "browser-session-cookie",
        scopes: [...AuthStandardClientScopes],
        audience: "rpc",
        client: { deviceType: "unknown" },
      });
      expect(yield* sessions.listActive()).toEqual([]);

      yield* TestClock.adjust(Duration.minutes(6));
      const expired = yield* Effect.flip(sessions.verifyWebSocketToken(ticket.token));
      expect(expired._tag).toBe("WebSocketTokenExpiredError");
      expect(yield* sessions.listActive()).toEqual([]);
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("rejects websocket tokens once the parent session has expired", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "short-lived",
        ttl: Duration.seconds(1),
      });
      const websocket = yield* sessions.issueWebSocketToken(issued.sessionId);

      yield* TestClock.adjust(Duration.seconds(2));

      const error = yield* Effect.flip(sessions.verifyWebSocketToken(websocket.token));
      expect(error._tag).toBe("WebSocketSessionExpiredError");
      if (error._tag === "WebSocketSessionExpiredError") {
        expect(error.sessionId).toBe(issued.sessionId);
        expect(error.expiresAt.epochMilliseconds).toBe(issued.expiresAt.epochMilliseconds);
        expect(error.observedAt.epochMilliseconds).toBeGreaterThan(
          error.expiresAt.epochMilliseconds,
        );
      }

      yield* sessions.revoke(issued.sessionId);
      expect((yield* Effect.flip(sessions.verify(issued.token)))._tag).toBe(
        "SessionTokenRevokedError",
      );
      expect((yield* Effect.flip(sessions.verifyWebSocketToken(websocket.token)))._tag).toBe(
        "WebSocketSessionRevokedError",
      );
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("extends a session once per step and refuses one that has ended", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const step = Duration.days(1);
      const issued = yield* sessions.issue({ subject: "owner" });
      const idle = yield* sessions.issue({ subject: "owner" });
      const millis = (expiresAt: Option.Option<DateTime.Utc>) =>
        Option.getOrNull(Option.map(expiresAt, (value) => value.epochMilliseconds));
      const stored = sessions
        .listActive()
        .pipe(
          Effect.map(
            (active) =>
              active.find((entry) => entry.sessionId === issued.sessionId)?.expiresAt
                .epochMilliseconds,
          ),
        );

      // Less than a step short: the row keeps its expiry.
      const near = DateTime.toUtc(DateTime.add(issued.expiresAt, { hours: 12 }));
      expect(millis(yield* sessions.extend(issued.sessionId, near, step))).toBe(
        issued.expiresAt.epochMilliseconds,
      );
      expect(yield* stored).toBe(issued.expiresAt.epochMilliseconds);

      const renewed = DateTime.toUtc(DateTime.add(issued.expiresAt, { days: 20 }));
      expect(millis(yield* sessions.extend(issued.sessionId, renewed, step))).toBe(
        renewed.epochMilliseconds,
      );
      // A second use that read the old expiry finds the row renewed and takes its deadline.
      const overlapping = DateTime.add(renewed, { minutes: 1 });
      expect(millis(yield* sessions.extend(issued.sessionId, overlapping, step))).toBe(
        renewed.epochMilliseconds,
      );
      expect(yield* stored).toBe(renewed.epochMilliseconds);

      yield* sessions.revoke(issued.sessionId);
      expect(millis(yield* sessions.extend(issued.sessionId, overlapping, step))).toBeNull();

      yield* TestClock.setTime(idle.expiresAt.epochMilliseconds);
      const afterExpiry = DateTime.toUtc(DateTime.add(idle.expiresAt, { days: 30 }));
      expect(millis(yield* sessions.extend(idle.sessionId, afterExpiry, step))).toBeNull();
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("lists active sessions, tracks connectivity, and revokes other sessions", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const administrative = yield* sessions.issue({
        subject: "desktop-bootstrap",
        scopes: ["orchestration:read", "access:write"],
        client: {
          label: "Desktop app",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
        },
      });
      const client = yield* sessions.issue({
        subject: "one-time-token",
        scopes: ["orchestration:read"],
        client: {
          label: "Julius iPhone",
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
      });
      const clientWebSocket = yield* sessions.issueWebSocketToken(client.sessionId);

      yield* sessions.markConnected(client.sessionId);
      const beforeRevoke = yield* sessions.listActive();
      const revokedCount = yield* sessions.revokeAllExcept(administrative.sessionId);
      const afterRevoke = yield* sessions.listActive();
      const revokedClient = yield* Effect.flip(sessions.verify(client.token));
      const revokedClientWebSocket = yield* Effect.flip(
        sessions.verifyWebSocketToken(clientWebSocket.token),
      );

      expect(beforeRevoke).toHaveLength(2);
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.connected).toBe(
        true,
      );
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.client.label).toBe(
        "Julius iPhone",
      );
      expect(
        beforeRevoke.find((entry) => entry.sessionId === administrative.sessionId)?.client
          .deviceType,
      ).toBe("desktop");
      expect(revokedCount).toBe(1);
      expect(afterRevoke).toHaveLength(1);
      expect(afterRevoke[0]?.sessionId).toBe(administrative.sessionId);
      expect(revokedClient._tag).toBe("SessionTokenRevokedError");
      if (revokedClient._tag === "SessionTokenRevokedError") {
        expect(revokedClient.sessionId).toBe(client.sessionId);
        expect(revokedClient.revokedAt.epochMilliseconds).toBeGreaterThanOrEqual(0);
      }
      expect(revokedClientWebSocket._tag).toBe("WebSocketSessionRevokedError");
      if (revokedClientWebSocket._tag === "WebSocketSessionRevokedError") {
        expect(revokedClientWebSocket.sessionId).toBe(client.sessionId);
        expect(revokedClientWebSocket.revokedAt.epochMilliseconds).toBeGreaterThanOrEqual(0);
      }
    }).pipe(Effect.provide(layerSessionStore())),
  );
});
