// 同步官网和应用中的 N9 插画与背景光晕。
// 由浏览器入口调用，图片地址由各自的打包器提供。
// 回到前台时重新读取本地时间，始终至多保留一个计时器。
import { watchBrandSky } from "../../packages/shared/src/brandSky.ts";

export function startBrandSky(icon: string) {
  const root = document.documentElement;
  let stop: (() => void) | undefined;
  function sync() {
    stop?.();
    if (document.hidden) return;
    stop = watchBrandSky((sky) => {
      if (root.dataset.n9Sky === sky) return;
      root.dataset.n9Sky = sky;
      root.style.setProperty("--n9-icon", `url("${icon}#${sky}")`);
    });
  }
  sync();
  document.addEventListener("visibilitychange", sync);
  window.addEventListener("focus", sync);
  return () => {
    stop?.();
    document.removeEventListener("visibilitychange", sync);
    window.removeEventListener("focus", sync);
  };
}
