// 在 Nitro 欢迎页播放星空和像素猫入场动画。
// 与 React Native 共用图层和时间轴，由 Nitro 负责加载与渲染。
// 图层未能及时加载时回退静态图，避免阻塞登录。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Image, View, type ViewRef } from "nitro-ui-renderer";
import { brandSkyAt, skyTint, watchBrandSky } from "@n9tools/shared/brandSky";
import {
  contentOpacity,
  duration,
  hasIdleMotion,
  layers,
  maxLoadWait,
  motion,
} from "@n9tools/client-runtime/welcome-motion";
import horizon from "../../../../mobile/assets/welcome-motion/horizon.jpg";
import orbits from "../../../../mobile/assets/welcome-motion/orbits.png";
import eyes from "../../../../mobile/assets/welcome-motion/eyes.png";
import mark from "../../../../mobile/assets/welcome-motion/mark.png";
import light from "../../../../mobile/assets/welcome-motion/light.png";
import trail from "../../../../mobile/assets/welcome-motion/trail.png";
import spark from "../../../../mobile/assets/welcome-motion/spark.png";
import welcome from "../../../../mobile/assets/welcome.jpg";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";

function SkyTint({ fallback = false }: { fallback?: boolean }) {
  const [sky, setSky] = useState(() => brandSkyAt(new Date()));
  useEffect(() => {
    let stop: (() => void) | undefined;
    function sync(state: string) {
      stop?.();
      stop = state === "active" ? watchBrandSky(setSky) : undefined;
    }
    sync(currentAppState());
    const unsubscribe = onAppStateChange(sync);
    return () => {
      unsubscribe();
      stop?.();
    };
  }, []);
  if (sky === "night") return null;
  return (
    <View
      layout={{ position: "absolute", top: 0, left: 0, width: "100%", height: "100%" }}
      style={{ background: skyTint[sky], opacity: fallback ? 0.6 : 1 }}
    />
  );
}

const sources = { horizon, orbits, mark, eyes, light, trail, spark };
async function loadLayers() {
  const [horizon, orbits, mark, eyes, light, trail, spark] = await Promise.all(
    [
      sources.horizon,
      sources.orbits,
      sources.mark,
      sources.eyes,
      sources.light,
      sources.trail,
      sources.spark,
    ].map((source) => source.loadImage()),
  );
  return { horizon, orbits, mark, eyes, light, trail, spark };
}

type Images = Awaited<ReturnType<typeof loadLayers>>;

export function WelcomeIntro({ width, children }: { width: number; children: ReactNode }) {
  const [images, setImages] = useState<Images | null>();
  const content = useRef<ViewRef>(null);
  const refs = useRef<(ViewRef | null)[]>([]);
  const elapsed = useRef(0);
  const unit = width / 640;
  useEffect(() => {
    let active = true;
    const timeout = setTimeout(() => finish(null), maxLoadWait);
    function finish(result: Images | null) {
      if (!active) return;
      active = false;
      clearTimeout(timeout);
      setImages(result);
    }
    void loadLayers().then(finish, () => finish(null));
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, []);
  useEffect(() => {
    if (!images || !unit) return;
    let id = 0;
    let previous: number | undefined;
    function tick() {
      const now = performance.now();
      const entering = elapsed.current < duration || previous === undefined;
      elapsed.current += Math.min(now - (previous ?? now), 64);
      previous = now;
      if (entering && content.current) content.current.opacity = contentOpacity(elapsed.current);
      layers.forEach((layer, index) => {
        if (!entering && !hasIdleMotion(layer)) return;
        const view = refs.current[index];
        if (!view) return;
        const frame = motion(layer, elapsed.current);
        view.setTranslation(frame.x * unit, frame.y * unit, 0);
        view.setScale(frame.scaleX, frame.scaleY, 1);
        view.setRotation((frame.rotation * 180) / Math.PI);
        view.opacity = frame.opacity;
      });
      id = requestAnimationFrame(tick);
    }
    // The full-screen sheet slides in over Chats before its artwork is visible.
    function sync(state: string) {
      cancelAnimationFrame(id);
      previous = undefined;
      if (state === "active") tick();
    }
    const entry = setTimeout(() => sync(currentAppState()), elapsed.current === 0 ? 530 : 0);
    const unsubscribe = onAppStateChange(sync);
    return () => {
      unsubscribe();
      clearTimeout(entry);
      cancelAnimationFrame(id);
    };
  }, [images, unit]);
  return (
    <>
      <View layout={{ width, height: 380 * unit, overflow: "hidden" }}>
        {images === null ? (
          <>
            <Image image={welcome} resizeMode="contain" layout={{ width, height: 380 * unit }} />
            <SkyTint fallback />
          </>
        ) : null}
        {images &&
          layers.map((layer, index) => (
            <View
              key={"index" in layer ? `${layer.name}-${layer.index}` : layer.name}
              ref={(node) => {
                refs.current[index] = node;
              }}
              style={{ opacity: 0 }}
              layout={{
                position: "absolute",
                left: 0,
                top: 0,
                width: layer.width * unit,
                height: layer.height * unit,
              }}
            >
              <Image
                image={images[layer.name]}
                resizeMode="stretch"
                layout={{ width: "100%", height: "100%" }}
              />
              {layer.name === "horizon" ? <SkyTint /> : null}
            </View>
          ))}
      </View>
      <View
        ref={content}
        style={{ opacity: images === null ? 1 : 0 }}
        layout={{
          width: "100%",
          maxWidth: 432,
          marginTop: 16,
          alignItems: "center",
          paddingLeft: 24,
          paddingRight: 24,
        }}
      >
        {children}
      </View>
    </>
  );
}
