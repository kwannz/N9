// 职责：流程角色模型的纯判定：需求路由文本生成能力校验与默认模型挑选。
// 边界：只依赖 contracts 的 provider 快照与设置类型；不读写客户端状态，不发 RPC。
// 核心不变量：provider 或目标模型显式 supportsTextGeneration === false 即不可用于需求路由。

import type {
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ServerProvider,
  ServerSettings,
} from "@n9tools/contracts";

import { resolveProjectDefaultProviderModelSelection } from "../../providerInstances";

function supportsRequirementsRouting(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
  model: string,
): boolean {
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  if (provider === undefined) return true;
  if (provider.supportsTextGeneration === false) return false;
  const modelSnapshot = provider.models.find((candidate) => candidate.slug === model);
  return modelSnapshot?.supportsTextGeneration !== false;
}

/** 任一目标环境的快照明确不支持文本生成时返回原因；未知实例/模型交给可用性校验。 */
export function getRequirementsRoutingUnsupportedReason(
  input: {
    readonly providersByEnvironment: ReadonlyArray<ReadonlyArray<ServerProvider>>;
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
  },
  unsupportedReason: string,
): string | null {
  return input.providersByEnvironment.some(
    (providers) => !supportsRequirementsRouting(providers, input.instanceId, input.model),
  )
    ? unsupportedReason
    : null;
}

/** 优先从支持文本生成的 provider 挑默认模型；一个都没有时回退原默认值以显示明确原因。 */
export function resolveRequirementsSeedSelection(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
}): ModelSelection | null {
  const textGenerationProviders = input.providers.filter(
    (provider) => provider.supportsTextGeneration !== false,
  );
  return (
    (textGenerationProviders.length > 0
      ? resolveProjectDefaultProviderModelSelection(
          textGenerationProviders,
          input.settings,
          input.projectId,
        )
      : null) ??
    resolveProjectDefaultProviderModelSelection(input.providers, input.settings, input.projectId)
  );
}
