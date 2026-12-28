// 职责：客户端实例化 Bot 读模型与写命令，覆盖全部 bots.* RPC。
// 边界：只通过 WebSocket RPC 契约访问环境；不复制服务端路由与升级规则。
// 不变量：写成功后刷新 Bot 列表与对应 Bot 读模型/记事缓存。
import { WS_METHODS, type Bot, type EnvironmentId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

export function activeBots(bots: ReadonlyArray<Bot>): ReadonlyArray<Bot> {
  return bots.filter((bot) => bot.status === "active");
}

export function createBotEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:list",
    tag: WS_METHODS.botsList,
    staleTimeMs: 5_000,
  });
  const get = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:get",
    tag: WS_METHODS.botsGet,
    staleTimeMs: 5_000,
  });
  const listNotes = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:list-notes",
    tag: WS_METHODS.botsListNotes,
    staleTimeMs: 2_000,
  });

  const refreshList = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    registry.refresh(list({ environmentId, input: {} }));
    registry.refresh(list({ environmentId, input: { includeDeleted: true } }));
  };
  const refreshBot = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    botId: string,
  ) => {
    refreshList(registry, environmentId);
    registry.refresh(get({ environmentId, input: { botId } }));
  };
  const refreshNotes = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    botId: string,
  ) => {
    registry.refresh(listNotes({ environmentId, input: { botId } }));
  };

  return {
    list,
    get,
    listNotes,
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:create",
      tag: WS_METHODS.botsCreate,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshList(registry, target.environmentId)),
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:update",
      tag: WS_METHODS.botsUpdate,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshBot(registry, target.environmentId, target.input.botId)),
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:remove",
      tag: WS_METHODS.botsRemove,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => {
          refreshList(registry, target.environmentId);
          registry.refresh(
            get({ environmentId: target.environmentId, input: { botId: target.input.botId } }),
          );
        }),
    }),
    restore: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:restore",
      tag: WS_METHODS.botsRestore,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshBot(registry, target.environmentId, target.input.botId)),
    }),
    previewUpgrade: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:preview-upgrade",
      tag: WS_METHODS.botsPreviewUpgrade,
    }),
    upgrade: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:upgrade",
      tag: WS_METHODS.botsUpgrade,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshBot(registry, target.environmentId, target.input.botId)),
    }),
    addNote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:add-note",
      tag: WS_METHODS.botsAddNote,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshNotes(registry, target.environmentId, target.input.botId)),
    }),
    updateNote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:update-note",
      tag: WS_METHODS.botsUpdateNote,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshNotes(registry, target.environmentId, target.input.botId)),
    }),
    removeNote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:remove-note",
      tag: WS_METHODS.botsRemoveNote,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshNotes(registry, target.environmentId, target.input.botId)),
    }),
    sendMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:send-message",
      tag: WS_METHODS.botsSendMessage,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshBot(registry, target.environmentId, target.input.botId)),
    }),
    rotateSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:rotate-session",
      tag: WS_METHODS.botsRotateSession,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshBot(registry, target.environmentId, target.input.botId)),
    }),
  };
}
