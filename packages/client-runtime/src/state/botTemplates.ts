// 职责：客户端 BotTemplate 读模型与写命令，覆盖全部 11 个 botTemplates.* RPC。
// 边界：只通过 WebSocket RPC 契约访问环境；不包含 admin 或房间权限字段。
// 不变量：写成功后刷新模板列表与对应版本历史；软删默认走 remove。
import { WS_METHODS, type BotTemplate, type BotTemplateId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

/** Keeps only non-deleted templates for pickers and management lists. */
export function activeBotTemplates(
  templates: ReadonlyArray<BotTemplate>,
): ReadonlyArray<BotTemplate> {
  return templates.filter((template) => template.status === "active");
}

/** Whether a room member instance can be upgraded to a newer template head version. */
export function memberUpgradeAvailable(
  pinnedVersion: BotTemplate["headVersion"],
  templateHeadVersion: BotTemplate["headVersion"],
): boolean {
  return templateHeadVersion > pinnedVersion;
}

/** Every room member instance a template picker may select. */
export function templateHeadById(
  templates: ReadonlyArray<BotTemplate>,
): ReadonlyMap<BotTemplateId, BotTemplate> {
  return new Map(templates.map((template) => [template.templateId, template]));
}

export function createBotTemplateEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bot-templates:list",
    tag: WS_METHODS.botTemplatesList,
    staleTimeMs: 5_000,
  });
  const get = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bot-templates:get",
    tag: WS_METHODS.botTemplatesGet,
    staleTimeMs: 5_000,
  });
  const getVersion = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bot-templates:get-version",
    tag: WS_METHODS.botTemplatesGetVersion,
    staleTimeMs: 30_000,
  });
  const listVersions = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bot-templates:list-versions",
    tag: WS_METHODS.botTemplatesListVersions,
    staleTimeMs: 5_000,
  });

  const refresh = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: Parameters<typeof list>[0]["environmentId"],
  ) => {
    registry.refresh(list({ environmentId, input: {} }));
    registry.refresh(list({ environmentId, input: { includeDeleted: true } }));
  };
  const refreshTemplate = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: Parameters<typeof list>[0]["environmentId"],
    templateId: BotTemplateId,
  ) => {
    refresh(registry, environmentId);
    registry.refresh(get({ environmentId, input: { templateId } }));
  };

  return {
    list,
    get,
    getVersion,
    listVersions,
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot-templates:create",
      tag: WS_METHODS.botTemplatesCreate,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) => Effect.sync(() => refresh(registry, target.environmentId)),
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot-templates:update",
      tag: WS_METHODS.botTemplatesUpdate,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => {
          refreshTemplate(registry, target.environmentId, target.input.templateId);
          registry.refresh(
            listVersions({
              environmentId: target.environmentId,
              input: { templateId: target.input.templateId },
            }),
          );
        }),
    }),
    clone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot-templates:clone",
      tag: WS_METHODS.botTemplatesClone,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) => Effect.sync(() => refresh(registry, target.environmentId)),
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot-templates:remove",
      tag: WS_METHODS.botTemplatesRemove,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshTemplate(registry, target.environmentId, target.input.templateId)),
    }),
    restore: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot-templates:restore",
      tag: WS_METHODS.botTemplatesRestore,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshTemplate(registry, target.environmentId, target.input.templateId)),
    }),
    importDirectory: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot-templates:import-directory",
      tag: WS_METHODS.botTemplatesImportDirectory,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) => Effect.sync(() => refresh(registry, target.environmentId)),
    }),
    exportDirectory: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bot-templates:export-directory",
      tag: WS_METHODS.botTemplatesExportDirectory,
    }),
  };
}
