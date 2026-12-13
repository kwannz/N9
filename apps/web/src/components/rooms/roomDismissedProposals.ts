// 职责：记住本设备忽略过的房间提议，让“忽略”在被忽略期间一直生效。
// 边界：只存提议 id；提议在服务端仍待审批，换设备或清存储后会再次出现。
// 不变量：列表按写入顺序去重并限制长度，旧 id 被挤掉后对应提议重新显示。
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

export const DISMISSED_ROOM_PROPOSALS_STORAGE_KEY = "t4code:rooms-dismissed-proposals:v1";

const DISMISSED_PROPOSALS_MAX = 200;
const DismissedProposalIds = Schema.Array(Schema.String);

export function useDismissedRoomProposals(): {
  readonly dismissed: ReadonlySet<string>;
  readonly dismiss: (deliveryId: string) => void;
  readonly restore: (deliveryId: string) => void;
} {
  const [ids, setIds] = useLocalStorage<ReadonlyArray<string>, ReadonlyArray<string>>(
    DISMISSED_ROOM_PROPOSALS_STORAGE_KEY,
    [],
    DismissedProposalIds,
  );
  return {
    dismissed: new Set(ids),
    dismiss: (deliveryId) =>
      setIds((current) =>
        [...new Set([...current.filter((id) => id !== deliveryId), deliveryId])].slice(
          -DISMISSED_PROPOSALS_MAX,
        ),
      ),
    restore: (deliveryId) => setIds((current) => current.filter((id) => id !== deliveryId)),
  };
}
