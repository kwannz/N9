// 职责：在 Bot / 成员默认模型变更时，仅对仍沿用旧 effective defaultModel 的活跃线程派发 thread.model-selection.set。
// 边界：比较前规范化模型表示（alias/canonical、大小写与裸 n9-harness/ 前缀）；跳过已删除线程；读取/派发失败会记录日志。
// oxlint-disable effecttsgo/node-builtin-import -- Command ids need a per-dispatch unique suffix.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  ProviderDriverKind,
  ThreadId,
  type ModelSelection,
  type ServerProvider,
} from "@n9tools/contracts";
import {
  advertisedProviderModel,
  createModelSelection,
  modelSelectionsEqual,
  normalizeModelSlug,
  providerModelMatchesModelName,
} from "@n9tools/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { loadModelValidationContext, type ModelValidationDependencies } from "./modelValidation.ts";

export interface ThreadModelUpdate {
  readonly threadId: ThreadId;
  readonly previous: ModelSelection;
  readonly next: ModelSelection;
}

export interface ThreadModelUpdateOptions {
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
}

function optionsEquivalent(left: ModelSelection, right: ModelSelection): boolean {
  if (left.instanceId !== right.instanceId) return false;
  return modelSelectionsEqual(
    {
      instanceId: left.instanceId,
      model: "__model__",
      ...(left.options === undefined ? {} : { options: left.options }),
    },
    {
      instanceId: right.instanceId,
      model: "__model__",
      ...(right.options === undefined ? {} : { options: right.options }),
    },
  );
}

function canonicalModelName(
  selection: ModelSelection,
  providers?: ReadonlyArray<ServerProvider> | undefined,
): string {
  const provider = providers?.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider !== undefined) {
    const advertised = advertisedProviderModel(provider, selection.model);
    if (advertised !== undefined) return advertised.slug;
  }
  const normalized = normalizeModelSlug(
    selection.model,
    provider?.driver ?? ProviderDriverKind.make(selection.instanceId),
  );
  return normalized ?? selection.model;
}

function canonicalSelection(
  selection: ModelSelection,
  providers?: ReadonlyArray<ServerProvider> | undefined,
): ModelSelection {
  return createModelSelection(
    selection.instanceId,
    canonicalModelName(selection, providers),
    selection.options,
  );
}

function modelSelectionsEquivalent(
  left: ModelSelection,
  right: ModelSelection,
  providers?: ReadonlyArray<ServerProvider> | undefined,
): boolean {
  if (left.instanceId !== right.instanceId) return false;
  if (!optionsEquivalent(left, right)) return false;
  const leftModel = canonicalModelName(left, providers);
  const rightModel = canonicalModelName(right, providers);
  return (
    leftModel.toLowerCase() === rightModel.toLowerCase() ||
    providerModelMatchesModelName({ slug: leftModel }, rightModel)
  );
}

export function threadModelUpdate(
  threadId: ThreadId,
  previous: ModelSelection,
  next: ModelSelection,
  options: ThreadModelUpdateOptions = {},
): ThreadModelUpdate | null {
  return modelSelectionsEquivalent(previous, next, options.providers)
    ? null
    : { threadId, previous, next };
}

export const dispatchThreadModelSelectionUpdates = Effect.fn(
  "modelPropagation.dispatchThreadModelSelectionUpdates",
)(function* (input: {
  readonly threads: ThreadManagementService.ThreadManagementService["Service"] | undefined;
  readonly updates: ReadonlyArray<ThreadModelUpdate>;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly validation?: ModelValidationDependencies | undefined;
}) {
  if (input.threads === undefined || input.updates.length === 0) return;
  const context =
    input.providers === undefined && input.validation !== undefined
      ? yield* loadModelValidationContext(input.validation)
      : null;
  const providers = input.providers ?? context?.providers;
  for (const update of input.updates) {
    if (modelSelectionsEquivalent(update.previous, update.next, providers)) continue;
    const records = yield* input.threads.getThreadRecords(update.threadId, []).pipe(
      Effect.asSome,
      Effect.catchCause((cause) =>
        Effect.logWarning("modelPropagation: failed to read thread records", {
          threadId: update.threadId,
          cause: String(cause),
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(records)) continue;
    const thread = (
      records.value as
        | {
            readonly thread?: {
              readonly deletedAt?: unknown;
              readonly modelSelection?: ModelSelection;
            };
          }
        | null
        | undefined
    )?.thread;
    if (thread === undefined || (thread.deletedAt !== null && thread.deletedAt !== undefined)) {
      continue;
    }
    const current = thread.modelSelection;
    if (current === undefined || !modelSelectionsEquivalent(current, update.previous, providers)) {
      continue;
    }
    const nextSelection = canonicalSelection(update.next, providers);
    if (modelSelectionsEquivalent(current, nextSelection, providers)) continue;
    yield* input.threads
      .dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`model-sync:${update.threadId}:${NodeCrypto.randomUUID()}`),
        threadId: update.threadId,
        modelSelection: nextSelection,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("modelPropagation: failed to sync thread model selection", {
            threadId: update.threadId,
            cause: String(cause),
          }),
        ),
      );
  }
});
