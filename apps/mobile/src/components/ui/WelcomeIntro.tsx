// 负责移动端欢迎插画和登录内容的同步入场。
// 通过 Reanimated 执行共享时间轴，入场后只更新有持续动效的图层。
// 减少动态效果、资源失败或超时时显示完整静态图，不阻塞登录。
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Image, useWindowDimensions, View, type ImageSourcePropType } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, {
  useFrameCallback,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { brandSkyAt, skyTint, watchBrandSky } from "@t4tools/shared/brandSky";
import {
  contentOpacity,
  duration,
  hasIdleMotion,
  layers,
  maxLoadWait,
  motion,
} from "@t4tools/client-runtime/welcome-motion";
import { useAppActive } from "../../lib/appState";

function SkyTint({ fallback = false }: { fallback?: boolean }) {
  const [sky, setSky] = useState(() => brandSkyAt(new Date()));
  const active = useAppActive();
  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- Subscribe to the local clock only while the native app is active.
  useEffect(() => {
    if (active) return watchBrandSky(setSky);
  }, [active]);
  if (sky === "night") return null;
  return (
    <View
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        backgroundColor: skyTint[sky],
        opacity: fallback ? 0.6 : 1,
      }}
    />
  );
}

const sources = {
  horizon: require("../../../assets/welcome-motion/horizon.jpg"),
  orbits: require("../../../assets/welcome-motion/orbits.png"),
  eyes: require("../../../assets/welcome-motion/eyes.png"),
  mark: require("../../../assets/welcome-motion/mark.png"),
  light: require("../../../assets/welcome-motion/light.png"),
  trail: require("../../../assets/welcome-motion/trail.png"),
  spark: require("../../../assets/welcome-motion/spark.png"),
} satisfies Record<(typeof layers)[number]["name"], ImageSourcePropType>;

function LayerImage({
  layer,
  clock,
  unit,
  ready,
  fallback,
}: {
  layer: (typeof layers)[number];
  clock: SharedValue<number>;
  unit: number;
  ready: () => void;
  fallback: () => void;
}) {
  const style = useAnimatedStyle(() => {
    const frame = motion(layer, clock.get());
    return {
      opacity: frame.opacity,
      transform: [
        { translateX: frame.x * unit },
        { translateY: frame.y * unit },
        { rotate: frame.rotation + "rad" },
        { scaleX: frame.scaleX },
        { scaleY: frame.scaleY },
      ],
    };
  });
  return (
    <>
      <Animated.Image
        accessible={false}
        source={sources[layer.name]}
        resizeMode="stretch"
        fadeDuration={0}
        onLoad={ready}
        onError={fallback}
        style={[
          {
            position: "absolute",
            left: 0,
            top: 0,
            width: layer.width * unit,
            height: layer.height * unit,
          },
          style,
        ]}
      />
      {layer.name === "horizon" ? <SkyTint /> : null}
    </>
  );
}

export function WelcomeIntro({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const availableHeight = window.height - insets.top - insets.bottom;
  const width = Math.max(
    0,
    Math.min(
      window.width - insets.left - insets.right,
      600,
      (Math.max(140, availableHeight - 322) * 640) / 380,
    ),
  );
  const reduced = useReducedMotion();
  const clock = useSharedValue(reduced ? duration : 0);
  const ambient = useSharedValue(0);
  const active = useAppActive();
  const waiting = useRef(layers.length);
  const [status, setStatus] = useState<"loading" | "ready" | "fallback">(
    reduced ? "fallback" : "loading",
  );
  const contentStyle = useAnimatedStyle(() => ({ opacity: contentOpacity(clock.get()) }));
  const timeline = useFrameCallback(
    useCallback(
      ({ timeSincePreviousFrame }: { timeSincePreviousFrame: number | null }) => {
        "worklet";
        const elapsed = ambient.get() + Math.min(timeSincePreviousFrame ?? 0, 64);
        ambient.set(elapsed);
        if (clock.get() < duration) clock.set(Math.min(elapsed, duration));
      },
      [ambient, clock],
    ),
    false,
  );
  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- Pause the native frame callback when the app leaves the foreground.
  useEffect(() => {
    timeline.setActive(active && status === "ready");
  }, [timeline, active, status]);
  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- Synchronize the native clock with image loading.
  useEffect(() => {
    if (status === "fallback") {
      clock.set(duration);
      return;
    }
    if (status === "ready") return;
    const timeout = setTimeout(() => setStatus("fallback"), maxLoadWait);
    return () => clearTimeout(timeout);
  }, [clock, status]);
  function onFallback() {
    setStatus("fallback");
  }
  function onLayerLoaded() {
    if (--waiting.current === 0) {
      setStatus((current) => (current === "loading" ? "ready" : current));
    }
  }
  return (
    <>
      <View pointerEvents="none" style={{ width, height: (width * 380) / 640, overflow: "hidden" }}>
        {status === "fallback" ? (
          <>
            <Image
              accessible={false}
              source={require("../../../assets/welcome.jpg")}
              resizeMode="contain"
              style={{ width, height: (width * 380) / 640 }}
            />
            <SkyTint fallback />
          </>
        ) : (
          layers.map((layer) => (
            <LayerImage
              key={"index" in layer ? `${layer.name}-${layer.index}` : layer.name}
              layer={layer}
              clock={hasIdleMotion(layer) ? ambient : clock}
              unit={width / 640}
              ready={onLayerLoaded}
              fallback={onFallback}
            />
          ))
        )}
      </View>
      <Animated.View className="mt-4 w-full max-w-[432px] items-center px-6" style={contentStyle}>
        {children}
      </Animated.View>
    </>
  );
}
