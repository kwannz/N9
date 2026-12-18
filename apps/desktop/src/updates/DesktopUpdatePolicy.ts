// 职责：解析桌面更新策略与受信 Feed 配置，独立于宿主托管服务开关决定是否启用更新。
// 边界：只读管理员策略文件与共享 URL 校验；不发起网络请求，不写入磁盘。
// 不变量：N9_SELF_UPDATE_ENABLED 关闭或策略 Feed 非法时 fail-closed 禁用更新，绝不接受明文/非受信 URL。
/**
 * DesktopUpdatePolicy - what the administrator's managed policy allows the desktop updater to do.
 * The desktop reads the policy file itself, before any backend runs, and fails closed: a policy it
 * cannot read turns updates off.
 *
 * @module DesktopUpdatePolicy
 */
import {
  managedUpdatesMessage,
  type ManagedPolicyDocument,
  type ManagedUpdatesMode,
} from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import { N9_SELF_UPDATE_ENABLED } from "@n9tools/shared/personalBuild";
import { resolveConfiguredReleaseFeedUrl } from "@n9tools/shared/cliRelease";

export interface UpdatePolicy {
  readonly mode: ManagedUpdatesMode;
  readonly feedUrl: string | undefined;
  readonly allowNightly: boolean;
  /** Why the updater is restricted, shown in place of update actions; `null` when unmanaged. */
  readonly message: string | null;
}

export class DesktopUpdatePolicy extends Context.Service<DesktopUpdatePolicy, UpdatePolicy>()(
  "@n9tools/desktop/updates/DesktopUpdatePolicy",
) {}

export const unmanagedUpdatePolicy: UpdatePolicy = {
  mode: "auto",
  feedUrl: undefined,
  allowNightly: true,
  message: null,
};

export function resolveUpdatePolicy(document: ManagedPolicyDocument | undefined): UpdatePolicy {
  const updates = document?.limits?.updates;
  if (document === undefined || updates === undefined) return unmanagedUpdatePolicy;
  const feedUrl =
    updates.feedUrl === undefined ? undefined : resolveConfiguredReleaseFeedUrl(updates.feedUrl);
  if (updates.feedUrl !== undefined && feedUrl === undefined) {
    return {
      mode: "off",
      feedUrl: undefined,
      allowNightly: false,
      message: "Updates are off because the managed update feed URL is not a trusted HTTPS source.",
    };
  }
  return {
    mode: updates.mode,
    feedUrl,
    allowNightly: updates.allowNightly ?? true,
    message: managedUpdatesMessage(document.organization),
  };
}

const { logInfo, logError } = DesktopObservability.makeComponentLogger("desktop-update-policy");

const make = Effect.gen(function* () {
  if (!N9_SELF_UPDATE_ENABLED) {
    return {
      mode: "off",
      feedUrl: undefined,
      allowNightly: false,
      message: "Updates are turned off in this build.",
    } satisfies UpdatePolicy;
  }
  return yield* (yield* DesktopManagedPolicy.DesktopManagedPolicy).read.pipe(
    Effect.map((found) => ({
      source: found?.source,
      policy: resolveUpdatePolicy(found?.document),
    })),
    Effect.tap(({ source, policy }) =>
      policy.message === null
        ? Effect.void
        : logInfo("managed policy restricts updates", {
            source,
            mode: policy.mode,
            customFeed: policy.feedUrl !== undefined,
            allowNightly: policy.allowNightly,
          }),
    ),
    Effect.map(({ policy }) => policy),
    Effect.catchTags({
      ManagedPolicyFileError: (error) =>
        logError("updates are off because the managed policy cannot be used", {
          path: error.path,
          reason: error.reason,
        }).pipe(
          Effect.as<UpdatePolicy>({
            mode: "off",
            feedUrl: undefined,
            allowNightly: false,
            message: `Updates are off because N9 cannot use the managed policy at ${error.path}. Contact your administrator.`,
          }),
        ),
    }),
  );
});

export const layer = Layer.effect(DesktopUpdatePolicy, make);

export const layerTest = (policy: UpdatePolicy = unmanagedUpdatePolicy) =>
  Layer.succeed(DesktopUpdatePolicy, policy);
