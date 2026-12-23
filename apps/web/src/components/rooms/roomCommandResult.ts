// 职责：把房间命令的 AsyncResult 失败翻译成能直接显示的一行文案与模型失败类别。
// 边界：只读失败原因；不重试、不改命令状态，成功时返回 null。
// 不变量：任何失败都给出非空文案；服务端 RoomError 的 message 优先。
import type { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { msg } from "gt-react";

import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  roomModelFailureKind,
  type RoomModelFailureKind,
} from "@n9tools/client-runtime/state/rooms";
import { m } from "../../i18n/messages";

export interface RoomCommandFailureInfo {
  readonly kind: RoomModelFailureKind | null;
  readonly message: string;
}

export function roomCommandFailureInfo<A, E>(
  result: AsyncResult.AsyncResult<A, E>,
): RoomCommandFailureInfo | null {
  if (result._tag !== "Failure") return null;
  const error = Cause.squash(result.cause);
  return {
    kind: roomModelFailureKind(error),
    message: errorDisplayMessage(error, m) ?? m(msg("The room request failed.")),
  };
}

export function roomCommandFailure<A, E>(result: AsyncResult.AsyncResult<A, E>): string | null {
  return roomCommandFailureInfo(result)?.message ?? null;
}
