import { useAtomValue } from "@effect/atom-react";
import { deriveTaskListNow } from "@n9tools/client-runtime/state/thread-execution";
import type { ScopedThreadRef } from "@n9tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const STEP_ICONS = {
  completed: "checkmark",
  running: "circle.inset.filled",
  pending: "circle",
} as const;

/** The running task list above the composer, collapsed to its current step like web's. */
export function ThreadTasksLine(props: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const now = useAtomValue(environmentThreadDetails.quietThreadAtom(props.threadRef), (thread) =>
    deriveTaskListNow(thread?.projection ?? null),
  );
  const [expanded, setExpanded] = useState(false);
  if (now === null) return null;
  return (
    <GlassSurface
      cornerRadius={22}
      layout={{ gap: 6, paddingTop: 6, paddingBottom: 6, paddingLeft: 14, paddingRight: 6 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 32 }}>
        <Icon name="checklist" size={13} color={theme.foreground} />
        <Text
          fontSize={13}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {`${m(msg`Tasks ${{ done: now.done }}/${{ total: now.total }}`)} · ${now.current.text}`}
        </Text>
        <Pressable
          onPress={() => setExpanded((value) => !value)}
          layout={{ height: 32, justifyContent: "center", paddingLeft: 12, paddingRight: 12 }}
          style={{ background: theme.secondaryButton, cornerRadius: 16 }}
        >
          <Text fontSize={13} fontWeight="medium" color={theme.secondaryButtonForeground}>
            {expanded ? m(msg("Hide")) : m(msg("Show all"))}
          </Text>
        </Pressable>
      </View>
      {expanded
        ? now.plan.steps.map((step) => (
            <View
              key={step.id}
              layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingRight: 8 }}
            >
              <Icon name={STEP_ICONS[step.status]} size={12} color={theme.iconSubtle} />
              <Text
                fontSize={13}
                fontWeight={step.status === "running" ? "medium" : undefined}
                color={step.status === "running" ? theme.foreground : theme.muted}
                layout={{ flex: 1 }}
              >
                {step.text}
              </Text>
            </View>
          ))
        : null}
    </GlassSurface>
  );
}
