import { type ReactNode, useLayoutEffect, useMemo, useRef } from "react";
import {
  GestureRecognizerState,
  LongPressGestureRecognizer,
  TapGestureRecognizer,
  View,
  type ViewProps,
  type ViewRef,
} from "nitro-ui-renderer";

import { setButtonAccessibility } from "./uikit.ts";

// Long enough that a scroll moves past `allowableMovement` first, so flicks never count as a press.
const PRESS_START_SECONDS = 0.05;
const LONG_PRESS_SECONDS = 0.5;

/**
 * A view that calls `onPress` on tap. With `onPressStart`, a finger resting on it for 50 ms also
 * counts: `onPressStart` fires then, and lifting it presses. UIKit lets only one of the two
 * recognizers win, so a press never fires twice. `onPressCancel` follows a start that did not press.
 * `onLongPress` fires after half a second held instead (for copy), and then no press follows.
 */
export function Pressable(
  props: Omit<ViewProps, "gestureRecognizers"> & {
    readonly onPress: () => void;
    readonly onPressStart?: () => void;
    readonly onPressCancel?: () => void;
    readonly onLongPress?: () => void;
    /** What VoiceOver calls the button. Needed when it shows only an icon; else its text is read. */
    readonly accessibilityLabel?: string;
    /** For a second target of what a neighbour already does, such as a row's chevron. */
    readonly accessibilityHidden?: boolean;
    /** Ignores presses, and is read as dimmed. */
    readonly disabled?: boolean;
    readonly selected?: boolean;
    /** Makes it a switch that is on or off. */
    readonly checked?: boolean;
    readonly children?: ReactNode;
  },
) {
  const {
    onPress,
    onPressStart,
    onPressCancel,
    onLongPress,
    accessibilityLabel = "",
    accessibilityHidden = false,
    disabled = false,
    selected = false,
    checked,
    ...viewProps
  } = props;
  const view = useRef<ViewRef | null>(null);
  useLayoutEffect(() => {
    if (view.current === null) return;
    setButtonAccessibility(view.current, {
      label: accessibilityLabel,
      hidden: accessibilityHidden,
      disabled,
      selected,
      ...(checked === undefined ? {} : { checked }),
    });
  }, [accessibilityLabel, accessibilityHidden, disabled, selected, checked]);
  const handlers = useRef({ onPress, onPressStart, onPressCancel, onLongPress, disabled });
  useLayoutEffect(() => {
    handlers.current = { onPress, onPressStart, onPressCancel, onLongPress, disabled };
  });
  const observesStart = onPressStart !== undefined;
  const observesLongPress = onLongPress !== undefined;
  const gestureRecognizers = useMemo(() => {
    const tap = new TapGestureRecognizer();
    tap.onTap = () => {
      if (!handlers.current.disabled) handlers.current.onPress();
    };
    if (observesLongPress) {
      const longPress = new LongPressGestureRecognizer();
      longPress.minimumPressDuration = LONG_PRESS_SECONDS;
      longPress.onLongPress = (recognizer) => {
        if (recognizer.state === GestureRecognizerState.Began) handlers.current.onLongPress?.();
      };
      return [tap, longPress];
    }
    if (!observesStart) return [tap];
    const hold = new LongPressGestureRecognizer();
    hold.minimumPressDuration = PRESS_START_SECONDS;
    hold.onLongPress = (recognizer) => {
      switch (recognizer.state) {
        case GestureRecognizerState.Began:
          handlers.current.onPressStart?.();
          break;
        case GestureRecognizerState.Ended:
          if (!handlers.current.disabled) handlers.current.onPress();
          break;
        case GestureRecognizerState.Cancelled:
        case GestureRecognizerState.Failed:
          handlers.current.onPressCancel?.();
          break;
      }
    };
    return [tap, hold];
  }, [observesStart, observesLongPress]);
  return <View ref={view} {...viewProps} gestureRecognizers={gestureRecognizers} />;
}
