import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@n9tools/contracts";
import { formatBytes } from "@n9tools/shared/formatBytes";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import type { SettingsRoutes } from "../../routes.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { environmentCacheSize } from "../../connection/cache.ts";
import { t4Platform } from "../../platform/native.ts";
import { clearEnvironmentCaches } from "../../state/clientCache.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, hitchRecorder, shareFile } from "../../ui/uikit.ts";
import { ActionRow, ConfirmRow, Note, SettingsPage, TextBlock, ToggleRow } from "./controls.tsx";
import { formatStartupCrashReport, type StartupCrashRecord } from "./crashLog.logic.ts";
import { clearStartupCrashRecords, loadStartupCrashRecords } from "./crashLog.ts";

export function AboutScreen() {
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const m = useMessages();
  const isAndroid = Platform.OS === "android";
  return (
    <SettingsPage>
      <GroupedSection
        title={m(msg({ context: "settings section about this mobile app" })`App`)}
        footer={
          isAndroid
            ? m(
                msg`${{ product: "N9" }} for Android, built on NitroUI. It shares ${{ package: "@n9tools/client-runtime" }} with the other clients.`,
              )
            : m(
                msg`${{ product: "N9" }} for iOS, built on NitroUI. It shares ${{ package: "@n9tools/client-runtime" }} with the other clients.`,
              )
        }
      >
        <GroupedRow
          icon="info.circle"
          title={m(msg("Version"))}
          detail={t4Platform().appVersion()}
        />
        <GroupedRow
          icon="atom"
          title={m(msg("Renderer"))}
          // oxlint-disable-next-line t4code/no-untranslated-copy -- framework name and version
          detail="Nitro UI 0.4.0"
        />
        <GroupedRow
          icon="cpu"
          title={m(msg("JavaScript engine"))}
          // oxlint-disable-next-line t4code/no-untranslated-copy -- engine name
          detail="Hermes"
        />
        <GroupedRow
          icon="internaldrive"
          title={m(msg("Client Storage"))}
          chevron
          onPress={() => navigation.push("ClientStorage", undefined)}
        />
        <GroupedRow
          icon="stethoscope"
          title={m(msg("Diagnostics"))}
          chevron
          onPress={() => navigation.push("Diagnostics", undefined)}
        />
      </GroupedSection>
      {presentations.size === 0 ? null : (
        <GroupedSection title={m(msg("Environments"))}>
          {[...presentations.entries()].map(([environmentId, presentation]) => (
            <GroupedRow
              key={environmentId}
              icon="server.rack"
              title={presentation.entry.target.label}
              detail={
                presentation.serverConfig === null
                  ? m(msg("Not connected"))
                  : `N9 ${presentation.serverConfig.environment.serverVersion}`
              }
            />
          ))}
        </GroupedSection>
      )}
    </SettingsPage>
  );
}

/** Each environment's cache size on disk, re-measured after a clear finishes. */
function useCacheSizes(
  environmentIds: ReadonlyArray<EnvironmentId>,
  busy: boolean,
): ReadonlyMap<EnvironmentId, number> | null {
  const [sizes, setSizes] = useState<ReadonlyMap<EnvironmentId, number> | null>(null);
  const key = environmentIds.join("\n");
  useEffect(() => {
    if (busy) return;
    let cancelled = false;
    void Promise.all(
      key
        .split("\n")
        .filter(Boolean)
        .map(async (id) => {
          const environmentId = id as EnvironmentId;
          return [environmentId, await environmentCacheSize(environmentId)] as const;
        }),
    ).then((entries) => {
      if (!cancelled) setSizes(new Map(entries));
    });
    return () => {
      cancelled = true;
    };
  }, [key, busy]);
  return sizes;
}

export function ClientStorageScreen() {
  const m = useMessages();
  const isAndroid = Platform.OS === "android";
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const [state, setState] = useState<{ readonly busy: boolean; readonly message: string | null }>({
    busy: false,
    message: null,
  });
  const entries = [...catalog.entries.entries()];
  const sizes = useCacheSizes(
    entries.map(([environmentId]) => environmentId),
    state.busy,
  );
  const clear = (environmentIds: ReadonlyArray<(typeof entries)[number][0]>) => {
    setState({ busy: true, message: null });
    void runAtomCommand(appAtomRegistry, clearEnvironmentCaches, environmentIds).then((result) =>
      setState({
        busy: false,
        message:
          result._tag === "Success"
            ? mNow(msg("Cleared."))
            : mNow(msg("Could not clear the cache.")),
      }),
    );
  };
  return (
    <SettingsPage>
      <Note>
        {isAndroid
          ? m(
              msg(
                "This device caches each environment's thread list, opened threads and server config in the app cache directory so threads paint before they load. Clearing it keeps your environments, sign-ins and settings; the cache refills as you use the app. Android may also clear it when storage runs low.",
              ),
            )
          : m(
              msg`This device caches each environment's thread list, opened threads and server config under ${{ path: "Library/Caches/t4code" }} so threads paint before they load. Clearing it keeps your environments, sign-ins and settings; the cache refills as you use the app. iOS may also clear it when storage runs low.`,
            )}
      </Note>
      <GroupedSection title={m(msg("Cached environments"))}>
        {entries.length === 0 ? (
          <TextBlock lines={[m(msg("No environments are cached."))]} />
        ) : null}
        {entries.map(([environmentId, entry]) => (
          <ConfirmRow
            key={environmentId}
            icon="internaldrive"
            title={m(msg`Clear ${{ environment: entry.target.label }}`)}
            {...(sizes?.has(environmentId)
              ? { detail: formatBytes(sizes.get(environmentId) ?? 0) }
              : {})}
            confirmTitle={m(msg`Tap again to clear ${{ environment: entry.target.label }}'s cache`)}
            destructive
            disabled={state.busy}
            onConfirm={() => clear([environmentId])}
          />
        ))}
      </GroupedSection>
      {entries.length > 1 ? (
        <GroupedSection>
          <ConfirmRow
            icon="trash"
            title={m(msg("Clear all cached data"))}
            confirmTitle={m(msg("Tap again to clear every environment's cache"))}
            destructive
            disabled={state.busy}
            onConfirm={() => clear(entries.map(([environmentId]) => environmentId))}
          />
        </GroupedSection>
      ) : null}
      {state.message === null ? null : <Note>{state.message}</Note>}
    </SettingsPage>
  );
}

function appIdentity() {
  const version = t4Platform().appVersion();
  const match = version.match(/^([^(]+?)(?:\s*\(([^)]+)\))?$/);
  return {
    version: match?.[1]?.trim() || version || "0.0.0",
    build: match?.[2]?.trim() || "nitro",
  };
}

function CrashRow(props: { readonly record: StartupCrashRecord }) {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const timestamp = new Date(props.record.timestamp).toLocaleString();
  return (
    <View layout={{ gap: 6, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      <Text fontSize={12} color={theme.tertiary}>
        {timestamp}
      </Text>
      <Text fontSize={14} fontWeight="medium" color={theme.danger} numberOfLines={4}>
        {props.record.description}
      </Text>
      {props.record.frames.length > 0 ? (
        <Text
          fontSize={12}
          lineHeight={17}
          color={theme.secondary}
          numberOfLines={4}
          {...(typography.monoFont ? { font: typography.monoFont } : {})}
        >
          {props.record.frames.slice(0, 4).join("\n")}
        </Text>
      ) : null}
    </View>
  );
}

/** Diagnostics: connection traces toggle, 7-day startup crash log, and frame hitch recording. */
export function DiagnosticsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const preferences = useAtomValue(preferencesAtom);
  const [crashState, setCrashState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly records: ReadonlyArray<StartupCrashRecord> }
  >({ status: "loading" });
  const [copiedCrash, setCopiedCrash] = useState(false);
  const [sharingCrash, setSharingCrash] = useState(false);
  const [on, setOn] = useState(() => hitchRecorder.isOn());
  const [report, setReport] = useState(() => hitchRecorder.report());

  useEffect(() => {
    let cancelled = false;
    void loadStartupCrashRecords().then((records) => {
      if (!cancelled) setCrashState({ status: "ready", records });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const records = crashState.status === "ready" ? crashState.records : [];
  const crashReportText = () => formatStartupCrashReport(records, appIdentity());

  return (
    <SettingsPage>
      <GroupedSection
        key="connection-traces"
        title={m(msg("Connection diagnostics"))}
        footer={m(
          msg`When the app connects to a computer through ${{ product: "N9 Connect" }}, it records how long each step took, any error type, an ID for this app session, and the app version. Traces never include your threads, prompts, or code.`,
        )}
      >
        <ToggleRow
          title={m(msg("Send connection traces"))}
          value={preferences.connectionTracesEnabled}
          onChange={(connectionTracesEnabled) => {
            void savePreferences({ connectionTracesEnabled });
          }}
        />
      </GroupedSection>

      <GroupedSection key="startup-crashes" title={m(msg("Startup crashes"))}>
        {crashState.status === "loading" ? (
          <View
            layout={{
              alignItems: "center",
              gap: 10,
              paddingLeft: 24,
              paddingRight: 24,
              paddingTop: 24,
              paddingBottom: 24,
            }}
          >
            <ActivityIndicator />
            <Text fontSize={14} color={theme.secondary} textAlign="center">
              {m(msg("Reading crash log…"))}
            </Text>
          </View>
        ) : records.length === 0 ? (
          <View
            layout={{
              alignItems: "center",
              gap: 8,
              paddingLeft: 24,
              paddingRight: 24,
              paddingTop: 24,
              paddingBottom: 24,
            }}
          >
            <Icon name="checkmark.circle" size={28} color={theme.icon} />
            <Text fontSize={16} fontWeight="medium" color={theme.foreground} textAlign="center">
              {m(msg("No startup crashes"))}
            </Text>
            <Text fontSize={14} color={theme.secondary} textAlign="center" numberOfLines={0}>
              {m(msg("Nothing has taken the app down during launch in the last 7 days."))}
            </Text>
          </View>
        ) : (
          records.map((record) => (
            <CrashRow key={`${record.timestamp}:${record.description}`} record={record} />
          ))
        )}
      </GroupedSection>

      <GroupedSection
        key="crash-actions"
        title={m(msg("Actions"))}
        footer={m(
          msg(
            "Paste or share the report into a GitHub issue. It contains the app version, the JavaScript error message, and the component stack. Error messages can quote values from the app, so read it over before sharing.",
          ),
        )}
      >
        <ActionRow
          icon={copiedCrash ? "checkmark" : "doc.on.doc"}
          title={copiedCrash ? m(msg("Copied")) : m(msg("Copy crash report"))}
          disabled={crashState.status !== "ready"}
          onPress={() => {
            copyText(crashReportText());
            setCopiedCrash(true);
          }}
        />
        <ActionRow
          icon="square.and.arrow.up"
          title={m(msg("Share crash report"))}
          busyTitle={m(msg("Preparing report…"))}
          busy={sharingCrash}
          disabled={crashState.status !== "ready"}
          onPress={() => {
            setSharingCrash(true);
            const bytes = new TextEncoder().encode(crashReportText());
            void shareFile(bytes, "t4code-crash-report.txt").finally(() => setSharingCrash(false));
          }}
        />
        {records.length > 0 ? (
          <ConfirmRow
            icon="trash"
            title={m(msg("Clear crash log"))}
            confirmTitle={m(msg("Tap again to clear startup crashes"))}
            destructive
            onConfirm={() => {
              void clearStartupCrashRecords().then(() => {
                setCrashState({ status: "ready", records: [] });
                setCopiedCrash(false);
              });
            }}
          />
        ) : null}
      </GroupedSection>

      <GroupedSection
        key="record"
        title={m(msg("Frame hitches"))}
        footer={m(
          msg(
            "Records every frame that misses the display's refresh, with the list rows built during it. Keeps the screen at 120 Hz while on, so turn it off when done.",
          ),
        )}
      >
        <ToggleRow
          title={m(msg("Record frame hitches"))}
          value={on}
          onChange={(value) => {
            hitchRecorder.set(value);
            setOn(value);
            setReport(hitchRecorder.report());
          }}
        />
        <GroupedRow
          icon="arrow.clockwise"
          title={m(msg("Refresh report"))}
          tint={theme.primary}
          onPress={() => setReport(hitchRecorder.report())}
        />
        <GroupedRow
          icon="doc.on.doc"
          title={m(msg("Copy report"))}
          tint={theme.primary}
          onPress={() => copyText(hitchRecorder.report())}
        />
        <GroupedRow
          icon="trash"
          title={m(msg("Clear"))}
          tint={theme.danger}
          onPress={() => {
            hitchRecorder.clear();
            setReport(hitchRecorder.report());
          }}
        />
      </GroupedSection>
      <GroupedSection
        key="report"
        title={m(msg({ context: "noun, the frame hitch report" })`Report`)}
      >
        <TextBlock lines={report.split("\n").slice(0, 40)} />
      </GroupedSection>
    </SettingsPage>
  );
}
