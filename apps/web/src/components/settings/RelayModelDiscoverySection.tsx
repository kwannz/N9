// 职责：中转站模型发现区块：探测 `/v1/models`、按过滤可见集勾选/全选/清空、手动批量录入与已选 tag 管理。
// 边界：只经 serverEnvironment.discoverProviderModels 调用服务端；模型集合运算与过滤复用 providerRelay.logic。
// 不变量：探测按钮在无地址或禁用时不可用；任何错误文案与界面绝不回显 API Key 原文；
// 已选模型保持非本次发现条目的顺序与存在；过期在途响应不得更新状态或回调；归一化地址仅在能写回时提示。
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import type {
  DiscoveredRelayModel,
  DiscoverProviderModelsResult,
  EnvironmentId,
  ProviderInstanceId,
  ProviderRelayDiscoveryProtocol,
} from "@n9tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { XIcon } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { formatContextWindow } from "./customModelEditor.logic";
import {
  clearDiscoveredRelayModels,
  filterDiscoveredRelayModels,
  mergeCustomRelayModels,
  parseManualRelayModelInput,
  relayMissingCredentialGuidance,
  selectAllDiscoveredRelayModels,
  toggleDiscoveredRelayModel,
  type CliRelayBaseUrlError,
} from "./providerRelay.logic";

export function CliRelayBaseUrlErrorMessage({ error }: { readonly error: CliRelayBaseUrlError }) {
  switch (error) {
    case "unsupported_protocol":
      return (
        <p role="alert" className="text-2xs text-destructive">
          <T>The Base URL must start with http:// or https://.</T>
        </p>
      );
    case "embedded_credentials":
      return (
        <p role="alert" className="text-2xs text-destructive">
          <T>Remove the username and password from the Base URL.</T>
        </p>
      );
    case "query_or_hash":
      return (
        <p role="alert" className="text-2xs text-destructive">
          <T>Remove the query string and fragment from the Base URL.</T>
        </p>
      );
    default:
      return (
        <p role="alert" className="text-2xs text-destructive">
          <T>Enter a valid absolute http(s) URL, for example https://api.example.com/v1.</T>
        </p>
      );
  }
}

export interface RelayModelDiscoverySectionProps {
  readonly environmentId: EnvironmentId;
  readonly protocol: ProviderRelayDiscoveryProtocol;
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly usesSecretReference?: boolean | undefined;
  readonly selectedModels: ReadonlyArray<string>;
  readonly onChangeSelectedModels: (
    models: ReadonlyArray<string>,
    discoveredModels?: ReadonlyArray<DiscoveredRelayModel>,
  ) => void;
  readonly onDiscoveredModelsChange?:
    | ((models: ReadonlyArray<DiscoveredRelayModel>) => void)
    | undefined;
  readonly onDraftInputChange?: ((value: string) => void) | undefined;
  readonly onNormalizedBaseUrl?: ((url: string) => void) | undefined;
  readonly disabled?: boolean | undefined;
}

const DISCOVERED_MODELS_PAGE_SIZE = 80;
const DISCOVERED_MODELS_SHOW_MORE_STEP = 100;
const SELECTED_MODELS_PREVIEW_LIMIT = 40;

type DiscoveryFailureView =
  | { readonly kind: "reason"; readonly reason: string }
  | { readonly kind: "message"; readonly message: string }
  | { readonly kind: "generic" };

interface DiscoverySuccessState {
  readonly requestKey: string;
  readonly result: DiscoverProviderModelsResult;
  readonly normalizedUrl: string | null;
}

interface DiscoveryFailureState {
  readonly requestKey: string;
  readonly failure: DiscoveryFailureView;
}

const discoveryRequestKey = (protocol: ProviderRelayDiscoveryProtocol, baseUrl: string): string =>
  `${protocol}\u0000${baseUrl}`;

const matchesDiscoveryRequestKey = (
  currentRequestKey: string,
  protocol: ProviderRelayDiscoveryProtocol,
  requestKey: string,
  normalizedUrl: string | null,
): boolean =>
  currentRequestKey === requestKey ||
  (normalizedUrl !== null &&
    normalizedUrl.length > 0 &&
    currentRequestKey === discoveryRequestKey(protocol, normalizedUrl));

const redactDraftSecret = (message: string, secret: string): string => {
  if (secret.length === 0) return message;
  let redacted = message.split(secret).join("[REDACTED]");
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) redacted = redacted.split(encoded).join("[REDACTED]");
  return redacted;
};

const isDiscoverProviderModelsErrorShape = (
  value: unknown,
): value is { readonly _tag: "DiscoverProviderModelsError"; readonly reason: string } => {
  if (typeof value !== "object" || value === null) return false;
  const record = value as { readonly _tag?: unknown; readonly reason?: unknown };
  return record._tag === "DiscoverProviderModelsError" && typeof record.reason === "string";
};

const discoveryFailureView = (
  failure: unknown,
  secret: string,
  resolve: MessageResolver,
): DiscoveryFailureView => {
  if (isDiscoverProviderModelsErrorShape(failure)) {
    return { kind: "reason", reason: failure.reason };
  }
  const message = errorDisplayMessage(failure, resolve);
  if (message !== null && message.trim().length > 0) {
    return { kind: "message", message: redactDraftSecret(message, secret) };
  }
  return { kind: "generic" };
};

function DiscoveryFailureMessage({
  failure,
  hasInstance,
  usesSecretReference,
}: {
  readonly failure: DiscoveryFailureView;
  readonly hasInstance: boolean;
  readonly usesSecretReference: boolean;
}) {
  if (failure.kind === "message") return <>{failure.message}</>;
  if (failure.kind === "generic") {
    return (
      <T>Could not fetch models from this endpoint. Check the URL and API key, then try again.</T>
    );
  }
  switch (failure.reason) {
    case "invalid_url":
      return (
        <T>
          The endpoint URL is invalid. Use an absolute http(s) URL without embedded credentials or a
          query string.
        </T>
      );
    case "origin_mismatch":
      return (
        <T>
          This endpoint URL does not match the origin bound to the instance's saved API key, so the
          saved key was not sent. Enter the API key for the new address and fetch models again.
        </T>
      );
    case "missing_credentials": {
      const guidance = relayMissingCredentialGuidance({ hasInstance, usesSecretReference });
      if (guidance === "save_instance_first") {
        return (
          <T>
            Save this instance first, then fetch models. The server can only resolve a saved secret
            reference on an existing instance.
          </T>
        );
      }
      if (guidance === "secret_reference_unresolved") {
        return (
          <T>
            The saved secret reference could not be resolved. Check the secret provider on this
            environment, or enter an API key above.
          </T>
        );
      }
      return (
        <T>No API key is available for this endpoint. Enter an API key and fetch models again.</T>
      );
    }
    case "unauthorized":
      return <T>The endpoint rejected the API key (HTTP 401). Check the key and try again.</T>;
    case "forbidden":
      return <T>The endpoint refused this API key (HTTP 403). Check its permissions.</T>;
    case "not_found":
      return <T>The endpoint has no /models route (HTTP 404). Check the Base URL.</T>;
    case "rate_limited":
      return <T>The endpoint is rate limiting model discovery (HTTP 429). Try again later.</T>;
    case "network_error":
      return <T>Could not reach the endpoint. Check the URL and network connection.</T>;
    case "invalid_response":
      return <T>The endpoint answered without a valid model list.</T>;
    case "upstream_error":
      return <T>The endpoint failed model discovery. Try again later.</T>;
    default:
      return <T>Could not fetch models from this endpoint. Try again.</T>;
  }
}

function DiscoveredModelRow({
  model,
  checked,
  disabled,
  onToggle,
}: {
  readonly model: DiscoveredRelayModel;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <label className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-muted/40">
      <Checkbox checked={checked} disabled={disabled} onCheckedChange={onToggle} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium text-foreground">{model.id}</span>
        {model.label !== undefined && model.label !== model.id ? (
          <span className="block truncate text-2xs text-muted-foreground">{model.label}</span>
        ) : null}
      </span>
      {model.ownedBy === undefined ? null : (
        <span className="shrink-0 text-2xs text-muted-foreground">{model.ownedBy}</span>
      )}
      {model.contextWindow === undefined ? null : (
        <span className="shrink-0 text-2xs text-muted-foreground">
          {gt`${{ window: formatContextWindow(model.contextWindow) }} context window`}
        </span>
      )}
    </label>
  );
}

export function RelayModelDiscoverySection({
  environmentId,
  protocol,
  baseUrl,
  apiKey,
  instanceId,
  usesSecretReference = false,
  selectedModels,
  onChangeSelectedModels,
  onDiscoveredModelsChange,
  onDraftInputChange,
  onNormalizedBaseUrl,
  disabled = false,
}: RelayModelDiscoverySectionProps) {
  const gt = useGT();
  const messages = useMessages();
  const manualModelsId = useId();
  const discover = useAtomCommand(serverEnvironment.discoverProviderModels, {
    reportFailure: false,
  });
  const [loading, setLoading] = useState(false);
  const [resultState, setResultState] = useState<DiscoverySuccessState | null>(null);
  const [failureState, setFailureState] = useState<DiscoveryFailureState | null>(null);
  const [filter, setFilter] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(DISCOVERED_MODELS_PAGE_SIZE);
  const [selectedExpanded, setSelectedExpanded] = useState(false);
  const [manualInput, setManualInput] = useState("");

  const trimmedBaseUrl = baseUrl.trim();
  const currentRequestKey = discoveryRequestKey(protocol, trimmedBaseUrl);
  const mountedRef = useRef(false);
  const requestSeqRef = useRef(0);
  const latestRequestKeyRef = useRef(currentRequestKey);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- publishes the committed endpoint key before an async discovery response checks it
  useLayoutEffect(() => {
    latestRequestKeyRef.current = currentRequestKey;
  }, [currentRequestKey]);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- tracks this section's mount lifecycle so a late discovery response cannot update state or parent callbacks
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const activeResultState =
    resultState !== null &&
    matchesDiscoveryRequestKey(
      currentRequestKey,
      protocol,
      resultState.requestKey,
      resultState.normalizedUrl,
    )
      ? resultState
      : null;
  const result = activeResultState?.result ?? null;
  const normalizedUrl = activeResultState?.normalizedUrl ?? null;
  const failure =
    failureState !== null && failureState.requestKey === currentRequestKey
      ? failureState.failure
      : null;
  const trimmedApiKey = (apiKey ?? "").trim();
  const selectedSet = new Set(selectedModels);
  const visibleModels = result === null ? [] : filterDiscoveredRelayModels(result.models, filter);
  const visibleModelIds = visibleModels.map((model) => model.id);
  const displayedModels = visibleModels.slice(0, visibleLimit);
  const displayedSelectedModels = selectedExpanded
    ? selectedModels
    : selectedModels.slice(0, SELECTED_MODELS_PREVIEW_LIMIT);
  const canFetch = !disabled && !loading && trimmedBaseUrl.length > 0;

  const notifySelectedModels = (next: ReadonlyArray<string>) => {
    const discoveredModels = result?.models ?? [];
    onChangeSelectedModels(next, discoveredModels);
    onDiscoveredModelsChange?.(discoveredModels);
  };

  const handleFetch = async () => {
    if (!canFetch) return;
    const requestSeq = requestSeqRef.current + 1;
    requestSeqRef.current = requestSeq;
    const requestProtocol = protocol;
    const requestBaseUrl = trimmedBaseUrl;
    const requestKey = discoveryRequestKey(requestProtocol, requestBaseUrl);
    const requestApiKey = trimmedApiKey;
    setVisibleLimit(DISCOVERED_MODELS_PAGE_SIZE);
    setLoading(true);
    setFailureState(null);
    const outcome = await discover({
      environmentId,
      input: {
        protocol: requestProtocol,
        baseUrl: requestBaseUrl,
        ...(requestApiKey.length > 0 ? { apiKey: requestApiKey } : {}),
        ...(instanceId !== undefined ? { instanceId } : {}),
      },
    });
    if (!mountedRef.current || requestSeq !== requestSeqRef.current) return;
    const normalized = outcome._tag === "Success" ? outcome.value.normalizedBaseUrl : "";
    const requestMatchesCurrentEndpoint =
      latestRequestKeyRef.current === requestKey ||
      (outcome._tag === "Success" &&
        normalized.length > 0 &&
        latestRequestKeyRef.current === discoveryRequestKey(requestProtocol, normalized));
    setLoading(false);
    if (!requestMatchesCurrentEndpoint) return;
    if (outcome._tag === "Success") {
      const nextNormalizedUrl =
        normalized.length > 0 && normalized !== requestBaseUrl ? normalized : null;
      setResultState({ requestKey, result: outcome.value, normalizedUrl: nextNormalizedUrl });
      onDiscoveredModelsChange?.(outcome.value.models);
      if (nextNormalizedUrl !== null) onNormalizedBaseUrl?.(nextNormalizedUrl);
      return;
    }
    if (isAtomCommandInterrupted(outcome)) return;
    setResultState(null);
    onDiscoveredModelsChange?.([]);
    setFailureState({
      requestKey,
      failure: discoveryFailureView(squashAtomCommandFailure(outcome), requestApiKey, messages),
    });
  };

  const handleToggleModel = (modelId: string) => {
    notifySelectedModels(toggleDiscoveredRelayModel(selectedModels, modelId));
  };

  const handleSelectAll = () => {
    notifySelectedModels(selectAllDiscoveredRelayModels(selectedModels, visibleModelIds));
  };

  const handleClear = () => {
    notifySelectedModels(clearDiscoveredRelayModels(selectedModels, visibleModelIds));
  };

  const commitManualModels = () => {
    if (disabled) return;
    const additions = parseManualRelayModelInput(manualInput);
    if (additions.length > 0) {
      notifySelectedModels(mergeCustomRelayModels(selectedModels, additions));
    }
    setManualInput("");
    onDraftInputChange?.("");
  };

  const handleRemoveSelectedModel = (slug: string) => {
    if (disabled) return;
    notifySelectedModels(selectedModels.filter((selected) => selected !== slug));
  };

  const hasVisibleSelected = visibleModelIds.some((id) => selectedSet.has(id));
  const allVisibleSelected =
    visibleModelIds.length > 0 && visibleModelIds.every((id) => selectedSet.has(id));

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!canFetch}
          onClick={handleFetch}
        >
          {loading ? <Spinner /> : null}
          {loading ? <T>Fetching models…</T> : <T>Fetch models (/v1/models)</T>}
        </Button>
        <span className="text-xs text-muted-foreground">
          <T>
            Selected: <Var>{selectedModels.length}</Var>
          </T>
        </span>
        {trimmedBaseUrl.length > 0 ? null : (
          <span className="text-2xs text-muted-foreground">
            <T>Enter a Base URL first to fetch models.</T>
          </span>
        )}
      </div>

      {failure === null ? null : (
        <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">
          <DiscoveryFailureMessage
            failure={failure}
            hasInstance={instanceId !== undefined}
            usesSecretReference={usesSecretReference}
          />
        </p>
      )}

      {result === null ? null : (
        <div className="grid gap-2 rounded-lg border border-border/70 p-2.5">
          <p className="text-2xs text-muted-foreground [overflow-wrap:anywhere]">
            <T>
              Endpoint:{" "}
              <code>
                <Var>{result.endpointUrl}</Var>
              </code>
            </T>
          </p>
          {normalizedUrl === null || onNormalizedBaseUrl === undefined ? null : (
            <p className="text-2xs text-muted-foreground [overflow-wrap:anywhere]">
              <T>
                Normalized endpoint URL to <Var>{normalizedUrl}</Var>.
              </T>
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Input
              size="sm"
              className="min-w-40 flex-1"
              value={filter}
              onChange={(event) => {
                setFilter(event.target.value);
                setVisibleLimit(DISCOVERED_MODELS_PAGE_SIZE);
              }}
              placeholder={gt`Filter models`}
              aria-label={gt`Filter discovered models`}
              spellCheck={false}
            />
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled || visibleModelIds.length === 0 || allVisibleSelected}
              onClick={handleSelectAll}
            >
              <T>Select all</T>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={disabled || !hasVisibleSelected}
              onClick={handleClear}
            >
              <T>Clear</T>
            </Button>
          </div>
          {visibleModels.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {result.models.length === 0 ? (
                <T>No models were returned by this endpoint.</T>
              ) : (
                <T>No models match this filter.</T>
              )}
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-2xs text-muted-foreground">
                  <T>
                    Showing <Var>{displayedModels.length}</Var> of <Var>{visibleModels.length}</Var>{" "}
                    models
                  </T>
                </p>
                {visibleModels.length > visibleLimit ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      setVisibleLimit((limit) => limit + DISCOVERED_MODELS_SHOW_MORE_STEP)
                    }
                  >
                    <T>Show more (+100)</T>
                  </Button>
                ) : null}
              </div>
              <div className="grid max-h-64 gap-0.5 overflow-y-auto">
                {displayedModels.map((model) => (
                  <DiscoveredModelRow
                    key={model.id}
                    model={model}
                    checked={selectedSet.has(model.id)}
                    disabled={disabled}
                    onToggle={() => handleToggleModel(model.id)}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      )}

      <div className="grid gap-2">
        <label className="text-xs font-medium text-foreground" htmlFor={manualModelsId}>
          <T>Add models manually</T>
        </label>
        <Textarea
          id={manualModelsId}
          size="sm"
          rows={2}
          value={manualInput}
          disabled={disabled}
          onChange={(event) => {
            setManualInput(event.target.value);
            onDraftInputChange?.(event.target.value);
          }}
          onBlur={commitManualModels}
          placeholder={gt`model-id-1, model-id-2`}
          spellCheck={false}
        />
        <div className="flex items-center justify-between gap-2">
          <p className="text-2xs text-muted-foreground">
            <T>Separate model IDs with commas, semicolons, or new lines.</T>
          </p>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={disabled || manualInput.trim().length === 0}
            onClick={commitManualModels}
          >
            <T>Add models</T>
          </Button>
        </div>
      </div>

      <div className="grid gap-1.5">
        <p className="text-xs font-medium text-foreground">
          <T>Selected models</T>
        </p>
        {selectedModels.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No models selected yet.</T>
          </p>
        ) : (
          <>
            <div className="flex flex-wrap gap-1.5">
              {displayedSelectedModels.map((slug) => (
                <span
                  key={slug}
                  className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/70 bg-muted/40 py-0.5 pr-0.5 pl-1.5"
                >
                  <code className="min-w-0 truncate font-mono text-2xs text-foreground">
                    {slug}
                  </code>
                  <Button
                    type="button"
                    size="icon-micro"
                    variant="ghost-muted"
                    disabled={disabled}
                    aria-label={gt`Remove ${{ model: slug }}`}
                    onClick={() => handleRemoveSelectedModel(slug)}
                  >
                    <XIcon className="size-3" />
                  </Button>
                </span>
              ))}
            </div>
            {selectedModels.length > SELECTED_MODELS_PREVIEW_LIMIT ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="w-fit"
                onClick={() => setSelectedExpanded((expanded) => !expanded)}
              >
                {selectedExpanded ? (
                  <T>Show fewer</T>
                ) : (
                  <T>
                    Show <Var>{selectedModels.length - SELECTED_MODELS_PREVIEW_LIMIT}</Var> more
                  </T>
                )}
              </Button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
