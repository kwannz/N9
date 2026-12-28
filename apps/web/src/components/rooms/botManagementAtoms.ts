// 职责：把 openClawBots.* 的读模型与命令接到网页的 atom runtime，供管理 Bots 弹窗使用。
// 边界：只通过 WebSocket RPC 契约读写；Bot、笔记、定时任务的真实数据都在服务端，这里不另存一份。
// 不变量：任何写操作结束后都刷新弹窗列表和房间共用的 Bot 列表；命令按环境串行执行。
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@n9tools/client-runtime/state/runtime";
import { WS_METHODS, type BotId, type EnvironmentId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import type { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { roomEnvironment } from "./roomAtoms";

const scheduler = createAtomCommandScheduler();
const concurrency = {
  mode: "serial" as const,
  key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
};

const bots = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:openclaw-bots:list",
  tag: WS_METHODS.openClawListBots,
  staleTimeMs: 5_000,
});
const schedules = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:openclaw-bots:schedules",
  tag: WS_METHODS.openClawListBotSchedules,
  staleTimeMs: 5_000,
});
const plugins = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:openclaw-bots:plugins",
  tag: WS_METHODS.openClawListBotPlugins,
  staleTimeMs: 5_000,
});

const refreshBots = (
  target: { readonly environmentId: EnvironmentId },
  registry: AtomRegistry.AtomRegistry,
) =>
  Effect.sync(() => {
    registry.refresh(bots({ environmentId: target.environmentId, input: {} }));
    registry.refresh(roomEnvironment.bots({ environmentId: target.environmentId, input: {} }));
  });

export const botManagementEnvironment = {
  bots,
  schedules,
  plugins,
  create: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:openclaw-bots:create",
    tag: WS_METHODS.openClawCreateBot,
    scheduler,
    concurrency,
    onSettled: refreshBots,
  }),
  updateIdentity: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:openclaw-bots:update-identity",
    tag: WS_METHODS.openClawUpdateBotIdentity,
    scheduler,
    concurrency,
    onSettled: refreshBots,
  }),
  setPaused: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:openclaw-bots:set-paused",
    tag: WS_METHODS.openClawSetBotPaused,
    scheduler,
    concurrency,
    onSettled: refreshBots,
  }),
  upsertSchedule: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:openclaw-bots:upsert-schedule",
    tag: WS_METHODS.openClawUpsertBotSchedule,
    scheduler,
    concurrency,
    onSettled: (
      target: { readonly environmentId: EnvironmentId; readonly input: { readonly botId: BotId } },
      registry,
    ) =>
      Effect.sync(() =>
        registry.refresh(
          schedules({ environmentId: target.environmentId, input: { botId: target.input.botId } }),
        ),
      ),
  }),
  bindPlugin: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:openclaw-bots:bind-plugin",
    tag: WS_METHODS.openClawBindMcpChannel,
    scheduler,
    concurrency,
    onSettled: (target, registry) =>
      Effect.andThen(
        refreshBots(target, registry),
        Effect.sync(() => {
          const { botId, projectId } = target.input;
          registry.refresh(
            plugins({
              environmentId: target.environmentId,
              input: { botId, ...(projectId === undefined ? {} : { projectId }) },
            }),
          );
        }),
      ),
  }),
};
