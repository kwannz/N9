// 职责：集中定义生产 MCP Gateway 层序，供 server.ts 与组合回归测试共用。
// 不变量：RoomAccessPolicy 显式接收共享持久化层，McpGateway 位于 runtime services 之下以便其可见。
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as RoomAccessPolicy from "../rooms/access/RoomAccessPolicy.ts";
import * as ContextHubService from "../contextHub/ContextHubService.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";

const layerMcpGateway = <EP, RP>(persistence: Layer.Layer<SqlClient.SqlClient, EP, RP>) =>
  McpGateway.layer.pipe(
    Layer.provideMerge(McpClientOAuth.layer.pipe(Layer.provide(ServerSecretStore.layer))),
    Layer.provide(RoomAccessPolicy.layer.pipe(Layer.provide(persistence))),
    Layer.provideMerge(ContextHubService.layer),
  );

export const layerRuntimeWithMcpGateway = <A, E, R, EP, RP>(
  runtimeServices: Layer.Layer<A, E, R>,
  persistence: Layer.Layer<SqlClient.SqlClient, EP, RP>,
) =>
  runtimeServices.pipe(
    Layer.provideMerge(layerMcpGateway(persistence)),
    Layer.provideMerge(persistence),
  );
