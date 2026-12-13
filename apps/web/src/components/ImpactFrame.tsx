// 职责：一次性的落锤反馈层：命中时先 50ms 微顿，再放一次 160ms 合成层冲击波，只动 transform 与 opacity。
// 边界：纯呈现，不读数据也不发请求；调用方用递增的 nonce 触发，nonce 为 0 时不渲染任何节点。
// 不变量：每次 nonce 至多播放一次，不循环、不空闲重绘；prefers-reduced-motion 下两个动画都不出现。
export function ImpactFrame(props: { readonly nonce: number }) {
  if (props.nonce === 0) return null;
  return (
    <>
      <span
        key={`impact-hitstop:${props.nonce}`}
        aria-hidden
        data-slot="impact-hitstop"
        className="pointer-events-none absolute inset-0 rounded-[inherit] bg-foreground/30 opacity-0 motion-safe:animate-impact-hitstop"
      />
      <span
        key={`impact-ring:${props.nonce}`}
        aria-hidden
        data-slot="impact-ring"
        className="pointer-events-none absolute inset-0 rounded-[inherit] border border-primary/70 bg-primary/10 opacity-0 motion-safe:animate-impact-ring"
      />
    </>
  );
}
