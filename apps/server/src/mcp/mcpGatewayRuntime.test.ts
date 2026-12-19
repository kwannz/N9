// oxlint-disable effecttsgo/node-builtin-import -- Seeds the OAuth grant key exactly like production.
import * as NodeCrypto from "node:crypto";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ProviderInstanceId,
  type ResolvedMcpServer,
  ThreadId,
} from "@n9tools/contracts";
import * as IdAllocator from "@n9tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@n9tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { FetchHttpClient } from "effect/http";
import { McpServer } from "effect/ai";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as RoomService from "../rooms/RoomService.ts";
import * as ContextHubService from "../contextHub/ContextHubService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as McpGateway from "./McpGateway.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGatewayRuntime from "./mcpGatewayRuntime.ts";
import { agentTools } from "./resolveAgentTools.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";

const providerInstanceId = {} as ProviderInstanceId;
const tombstonedThread = ThreadId.make("thread:tombstoned");
const unmanagedThread = ThreadId.make("thread:unmanaged");
const serverUrl = "https://docs.example.test/mcp";

const layerProviderSessionManagerDeps = Layer.mergeAll(
  Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {} as never),
  Layer.succeed(CommandOutputHub.CommandOutputHub, {} as never),
  Layer.succeed(EventSink.EventSinkV2, {} as never),
  Layer.succeed(IdAllocator.IdAllocatorV2, {} as never),
  Layer.succeed(McpProviderSessions.McpProviderSessions, {
    clear: () => Effect.void,
  } as never),
  Layer.succeed(McpSessionRegistry.McpSessionRegistry, {
    revokeThread: () => Effect.void,
    revokeProviderSession: () => Effect.void,
  } as never),
  Layer.succeed(ProjectionStore.ProjectionStoreV2, {} as never),
  Layer.succeed(ProviderEventIngestor.ProviderEventIngestorV2, {} as never),
  Layer.succeed(ProviderInstallationGate.ProviderInstallationGate, {} as never),
  Layer.succeed(ThreadCommandExecutor.ThreadCommandExecutor, {} as never),
  Layer.succeed(ThreadManagementService.ThreadManagementService, {} as never),
);

const layerRoomServiceDeps = Layer.mergeAll(
  Layer.succeed(ThreadManagementService.ThreadManagementService, {} as never),
  ServerSettings.layerTest(),
  ProviderRegistry.layerEmpty,
  Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size))),
  ),
);

it.effect(
  "production composition provides McpGateway and ThreadAccessPolicyPort to runtime consumers",
  () =>
    Effect.gen(function* () {
      const observed = yield* Ref.make<{ readonly gateway: boolean; readonly oauth: boolean }>({
        gateway: false,
        oauth: false,
      });
      const workerSawGateway = yield* Ref.make(false);
      const persistence = SqlitePersistence.layerMemory;

      const layerRuntimeProbe = Layer.effectDiscard(
        Effect.gen(function* () {
          const gateway = yield* Effect.serviceOption(McpGateway.McpGateway);
          const oauth = yield* Effect.serviceOption(McpClientOAuth.McpClientOAuth);
          yield* Ref.set(observed, {
            gateway: Option.isSome(gateway),
            oauth: Option.isSome(oauth),
          });
        }),
      );

      const layerExecutorProbe = Layer.effect(
        EffectWorker.OrchestrationEffectExecutorV2,
        Effect.gen(function* () {
          const gateway = yield* Effect.serviceOption(McpGateway.McpGateway);
          yield* Ref.set(workerSawGateway, Option.isSome(gateway));
          return {
            execute: () => Effect.void,
          } as never;
        }),
      );

      const runtime = Layer.mergeAll(
        layerRuntimeProbe,
        ProviderSessionManager.layerWithOptions().pipe(
          Layer.provide(layerProviderSessionManagerDeps),
        ),
        EffectWorker.layerWithOptions().pipe(
          Layer.provide(
            Layer.merge(
              Layer.succeed(EffectOutbox.EffectOutboxV2, {} as never),
              layerExecutorProbe,
            ),
          ),
        ),
        RoomService.layerWithOptions({ botsRootDir: null }).pipe(
          Layer.provide(layerRoomServiceDeps),
        ),
      ).pipe(Layer.provideMerge(persistence));

      const composed = McpGatewayRuntime.layerRuntimeWithMcpGateway(runtime, persistence).pipe(
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "n9-mcp-runtime-composition-" }),
        ),
        Layer.provide(
          Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer, FetchHttpClient.layer),
        ),
      );

      yield* Effect.gen(function* () {
        assert.deepStrictEqual(yield* Ref.get(observed), { gateway: true, oauth: true });
        assert.isTrue(yield* Ref.get(workerSawGateway));

        const sql = yield* SqlClient.SqlClient;
        const gateway = yield* McpGateway.McpGateway;
        const oauth = yield* McpClientOAuth.McpClientOAuth;
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        yield* RoomService.RoomService;
        assert.isDefined(oauth);
        assert.isDefined(sessions);

        const server: ResolvedMcpServer = {
          name: "docs",
          transport: { type: "http", url: serverUrl, headers: [] },
        };
        const key = `mcp-client-oauth-${NodeCrypto.createHash("sha256")
          .update(`docs\u0000${serverUrl}`)
          .digest("hex")
          .slice(0, 32)}`;
        const token = {
          accessToken: "token",
          tokenEndpoint: "https://docs.example.test/token",
          clientId: "client",
          issuer: "https://docs.example.test",
          resource: serverUrl,
          url: serverUrl,
        };
        yield* secretStore.set(key, new TextEncoder().encode(JSON.stringify(token)));
        yield* sql`
        INSERT INTO room_deleted_tombstoned_threads (thread_id, room_id, instance_id, deleted_at)
        VALUES (${tombstonedThread}, 'room:r', 'rmi:i', '2026-01-01T00:00:00.000Z')
      `;

        const scopeFor = (threadId: ThreadId) =>
          ({
            environmentId: EnvironmentId.make("env:test"),
            capabilities: new Set(),
            issuedAt: 0,
            requestNamespace: "test",
            thread: { threadId, providerSessionId: "cred-1", providerInstanceId },
            client: undefined,
          }) as unknown as McpInvocationContext.McpThreadInvocationScope;
        const route = (threadId: ThreadId) =>
          gateway.route({
            enabled: true,
            providerInstanceId,
            threadId,
            credentialId: "cred-1",
            endpoint: "https://n9.example.test/mcp",
            authorizationHeader: "Bearer cred-1",
            tools: agentTools([server], []),
          });
        yield* route(tombstonedThread);
        yield* route(unmanagedThread);
        assert.isUndefined(yield* gateway.upstream(scopeFor(tombstonedThread), "docs"));
        assert.isDefined(yield* gateway.upstream(scopeFor(unmanagedThread), "docs"));
        assert.isTrue(yield* gateway.routes(unmanagedThread, "docs"));

        yield* sessions.clearMcpSession(unmanagedThread);
        assert.isFalse(yield* gateway.routes(unmanagedThread, "docs"));
      }).pipe(Effect.provide(composed));
    }),
);

it.effect(
  "production composition provides ContextHubService and registers all 8 Context Hub tools",
  () =>
    Effect.gen(function* () {
      const persistence = SqlitePersistence.layerMemory;
      const observedService = yield* Ref.make<
        ContextHubService.ContextHubService["Service"] | undefined
      >(undefined);
      const runtime = Layer.mergeAll(
        McpHttpServer.layerContextHubToolkit.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              McpHttpServer.layerInProcessMcpServer,
              Layer.succeed(ThreadManagementService.ThreadManagementService, {} as never),
            ),
          ),
        ),
        Layer.effectDiscard(
          Effect.gen(function* () {
            const service = yield* ContextHubService.ContextHubService;
            yield* Ref.set(observedService, service);
          }),
        ),
      ).pipe(Layer.provideMerge(ContextHubService.layer));
      const composed = McpGatewayRuntime.layerRuntimeWithMcpGateway(runtime, persistence).pipe(
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "n9-context-hub-runtime-" })),
        Layer.provide(
          Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer, FetchHttpClient.layer),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ContextHubService.ContextHubService;
        assert.isDefined(service);
        assert.strictEqual(yield* Ref.get(observedService), service);
        const server = yield* McpServer.McpServer;
        assert.deepStrictEqual(server.tools.map(({ tool }) => tool.name).toSorted(), [
          "ctx_get",
          "ctx_index",
          "ctx_put",
          "ctx_search",
          "ctx_ssot_get",
          "ctx_ssot_patch",
          "skill_get",
          "skill_search",
        ]);
      }).pipe(Effect.provide(composed));
    }),
);
