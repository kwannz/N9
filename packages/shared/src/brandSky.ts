// 按设备本地时间为 N9 插画选择天空，供网站和两套客户端共用。
// 不读取位置或服务端时区；订阅者负责在离开页面时释放计时器。
// 时段包含起点，跨日后从下一个清晨重新开始。
// oxlint-disable effecttsgo/global-date -- 本地日历边界必须跟随设备时区与夏令时。
export const skyTint = {
  dawn: "#ff9d9742",
  day: "#20b9ff4d",
  dusk: "#ff65333d",
  night: "#00000000",
} as const;
export type BrandSky = keyof typeof skyTint;

const schedule = [
  { until: 6, sky: "night" },
  { until: 9, sky: "dawn" },
  { until: 17, sky: "day" },
  { until: 20, sky: "dusk" },
  { until: 24 + 6, sky: "night" },
] as const;

function period(date: Date) {
  return schedule.find(({ until }) => date.getHours() < until)!;
}

export function brandSkyAt(date: Date): BrandSky {
  return period(date).sky;
}

export function watchBrandSky(listener: (sky: BrandSky) => void) {
  let timer: ReturnType<typeof setTimeout>;
  let current: BrandSky | undefined;
  function update() {
    const now = new Date();
    const { until, sky } = period(now);
    const next = new Date(now);
    next.setHours(until, 0, 0, 0);
    // oxlint-disable-next-line effecttsgo/global-timers -- 浏览器和原生入口共用一个可取消的定时器，无需启动 Effect 运行时。
    timer = setTimeout(update, next.getTime() - now.getTime());
    if (current !== sky) {
      current = sky;
      listener(sky);
    }
  }
  update();
  return () => clearTimeout(timer);
}
