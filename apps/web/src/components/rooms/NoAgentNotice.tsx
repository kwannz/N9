// 职责：判断新房间有没有可用的 Agent 来承载，没有时说明原因并给出去设置的按钮。
// 边界：只读已加载的环境配置；挑选规则与新建会话、服务端建房共用 @n9tools/shared/providerSelection。
// 不变量：配置还没加载时不拦；只要设过默认模型或有一个可用的 Agent 就不提示。
import type { EnvironmentId, ProjectId } from "@n9tools/contracts";
import { scopeProjectRef } from "@n9tools/client-runtime/environment";
import { resolveProjectSettings } from "@n9tools/shared/projectSettings";
import { resolveProjectDefaultProviderModelSelection } from "@n9tools/shared/providerSelection";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { T } from "gt-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useProject } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";

export function useRoomLacksAgent(
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
): boolean {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const settings = useEnvironmentSettings(environmentId);
  const project = useProject(projectId === null ? null : scopeProjectRef(environmentId, projectId));
  return (
    providers !== null &&
    projectId !== null &&
    resolveProjectSettings(settings, projectId, project).settings.defaultModelSelection === null &&
    resolveProjectDefaultProviderModelSelection(providers, settings, projectId) === null
  );
}

export function NoAgentNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly onLeave?: () => void;
}) {
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 text-sm">
      <p className="min-w-48 flex-1 text-muted-foreground">
        <T>
          No agent on this machine can run yet. Add one or sign in to one in Settings, then come
          back.
        </T>
      </p>
      <Button
        size="compact"
        variant="outline"
        render={
          <Link
            to="/settings/providers"
            search={{ environmentId: props.environmentId }}
            onClick={props.onLeave}
          />
        }
      >
        <T>Open provider settings</T>
      </Button>
    </div>
  );
}
