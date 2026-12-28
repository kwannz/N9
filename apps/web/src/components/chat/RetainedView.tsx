// 职责：把一块界面藏起来但不卸载：DOM、滚动位置与 state 都留着，再次显示时原样回来。
// 边界：只包一层 React Activity；什么时候藏由调用方决定。
// 不变量：藏着时 effect 全部停掉、ref 断开，且停在最后一次显示的内容上，不随父组件渲染；从未显示过就什么也不挂载。
import { Activity, useState, type ReactNode } from "react";

export function RetainedView(props: { readonly visible: boolean; readonly children: ReactNode }) {
  const { visible, children } = props;
  const [shown, setShown] = useState<ReactNode>(null);
  if (visible && shown !== children) setShown(children);
  return <Activity mode={visible ? "visible" : "hidden"}>{visible ? children : shown}</Activity>;
}
