// 为两端欢迎页计算背景、轨道和像素猫的单帧变换。
// React Native 的 worklet 和 Nitro 的动画回调共用此函数，不能依赖平台 API。
// 坐标基于 640 × 380，入场结束后仅更新背景、星芒和像素猫。
const orbits = [
  [322, 155, 185, 44, -18],
  [312, 159, 215, 68, 14],
  [322, 156, 254, 66, -13],
] as const;
const lights = [
  [0, 3.98, 1.9],
  [0, 5.38, 3.3],
  [0, 2.13, 2.85],
  [1, 3.59, 2.8],
  [1, 0.46, 1.7],
  [2, 5.85, 1.55],
  [2, 1.1, 2.05],
  [1, 1.4, 1.28],
] as const;
export const duration = 2200;
// Missing artwork must never keep sign-in hidden.
export const maxLoadWait = 1000;
export const layers = [
  { name: "horizon", width: 640, height: 380 },
  { name: "orbits", width: 640, height: 270 },
  ...lights.map((_, index) => ({ name: "trail", width: 80, height: 4, index }) as const),
  ...lights.map((_, index) => ({ name: "light", width: 64, height: 64, index }) as const),
  { name: "mark", width: 140, height: 108 },
  { name: "eyes", width: 140, height: 108 },
  { name: "spark", width: 128, height: 44 },
] as const;
type Layer = (typeof layers)[number];

export function hasIdleMotion(layer: Layer) {
  return (
    layer.name === "horizon" ||
    layer.name === "spark" ||
    layer.name === "mark" ||
    layer.name === "eyes"
  );
}

// 眨眼时保留细线，眼睛上下沿同步移动，不切换可见性。
function blinkAmount(ms: number) {
  "worklet";
  const phase = ms % 32000;
  for (const start of [1400, 5910, 12420, 15570, 21110, 27900]) {
    if (phase < start) break;
    if (phase < start + 280) return 0.76 * Math.sin(Math.PI * ((phase - start) / 280)) ** 2;
  }
  return 0;
}

function step(ms: number, begin: number, length: number) {
  "worklet";
  return Math.max(0, Math.min(1, (ms - begin) / length));
}
function smooth(t: number) {
  "worklet";
  return t * t * (3 - 2 * t);
}
function ease(t: number) {
  "worklet";
  return 1 - (1 - t) ** 3;
}

export function contentOpacity(ms: number) {
  "worklet";
  return smooth(step(ms, 240, 440));
}

export function motion(layer: Layer, ms: number) {
  "worklet";
  const position = (
    x: number,
    y: number,
    opacity: number,
    scaleX = 1,
    scaleY = scaleX,
    rotation = 0,
  ) => ({ x: x - layer.width / 2, y: y - layer.height / 2, opacity, scaleX, scaleY, rotation });
  const rise = 32 * (1 - ease(step(ms, 0, 1120)));
  const dawn = smooth(step(ms, 0, 970));
  if (layer.name === "horizon") {
    const drift = Math.sin((Math.PI * Math.max(0, ms - duration)) / 16000) ** 2;
    const zoom = 1 + 0.045 * (1 - smooth(step(ms, 0, duration))) + 0.04 * drift;
    return position(320, 190 + rise, 0.28 + 0.72 * dawn, zoom);
  }
  if (layer.name === "orbits") {
    const t = ease(step(ms, 90, 1240));
    return position(320, 135 + rise, smooth(step(ms, 80, 860)), 0.78 + 0.22 * t, 0.6 + 0.4 * t);
  }
  if (layer.name === "mark" || layer.name === "eyes") {
    const t = ease(step(ms, 140, 1240));
    const jump = 10 * Math.sin(Math.PI * step(ms, 420, 820)) ** 2;
    const lift = 4 * Math.sin((Math.PI * Math.max(0, ms - duration)) / 4800) ** 2;
    const scale = 0.87 + 0.13 * t;
    const blink = layer.name === "eyes" ? blinkAmount(ms) : 0;
    // 以三倍图中的眼睛中心为轴压缩，避免眨眼时向上偏移。
    const y = 136 + (1 - t) * 32 - jump - lift + ((188.2 - 162) / 3) * blink;
    return position(320, y, smooth(step(ms, 135, 550)), scale, scale * (1 - blink));
  }
  if (layer.name === "spark") {
    const drift = Math.sin((Math.PI * Math.max(0, ms - duration)) / 24000) ** 2;
    const x = 205 + 172 * ease(step(ms, 140, 1330)) - 114 * drift;
    const flare = 0.7 + 0.3 * dawn + 0.53 * Math.sin(Math.PI * step(ms, 250, 1300)) ** 4;
    return position(x, 826 - Math.sqrt(598 ** 2 - (x - 320) ** 2) + rise, 0.6 + 0.4 * dawn, flare);
  }
  const j = layer.index;
  const [i, end, radius] = lights[j]!;
  const [cx, cy, a, b, tilt] = orbits[i];
  const start = 85 + i * 155 + (j % 3) * 98;
  const t = step(ms, start, Math.min(1300 + 70 * j, duration - start));
  const travel = (i === 1 ? -1 : 1) * (1.88 + 0.23 * (j % 4));
  const angle = end - travel * (1 - t) ** 1.8;
  const k = (tilt * Math.PI) / 180;
  const x = cx + a * Math.cos(angle) * Math.cos(k) - b * Math.sin(angle) * Math.sin(k);
  const y = cy + a * Math.cos(angle) * Math.sin(k) + b * Math.sin(angle) * Math.cos(k);
  const glow =
    smooth(t * 5 > 1 ? 1 : t * 5) *
    step(826 - Math.sqrt(598 ** 2 - (x - 320) ** 2) + rise - y, 0, 8);
  if (layer.name === "light") {
    return position(x, y, glow, (radius / 4) * (1 + 0.29 * Math.sin(Math.PI * t) ** 2));
  }
  const direction = Math.atan2(b * Math.cos(angle) * travel, -a * Math.sin(angle) * travel) + k;
  const length = Math.min(
    78,
    Math.hypot(a * Math.sin(angle), b * Math.cos(angle)) * 0.36 * (1 - t) ** 0.7,
  );
  return position(
    x - length * 0.5 * Math.cos(direction),
    y - length * 0.5 * Math.sin(direction),
    glow * Math.sin(Math.PI * t) ** 0.65,
    Math.max(0.001, length / 80),
    0.8,
    direction,
  );
}
