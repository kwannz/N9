// 职责：房间功能的 Labs 开关，保存在本设备上；命令面板与设置页共用同一个键。
// 边界：这是纯客户端的前端开关，不改变服务端能力；关闭只隐藏入口，不清除任何房间数据。
// 不变量：读写同一 localStorage 键；关闭后入口消失，重新打开后房间仍在。
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

const ROOMS_LABS_STORAGE_KEY = "n9code:rooms-labs-enabled";

/** Rooms ship on: the Labs switch is now an opt-out, and the stored value wins once set. */
export function useRoomsLabsEnabled(): boolean {
  const [enabled] = useLocalStorage(ROOMS_LABS_STORAGE_KEY, true, Schema.Boolean);
  return enabled;
}

export function useSetRoomsLabsEnabled(): (enabled: boolean) => void {
  const [, setEnabled] = useLocalStorage(ROOMS_LABS_STORAGE_KEY, true, Schema.Boolean);
  return setEnabled;
}
