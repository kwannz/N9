// 职责：把房间命令的 AsyncResult 失败翻译成能直接显示的一行文案。
// 边界：只读失败原因；不重试、不改命令状态，成功时返回 null。
// 不变量：任何失败都给出非空文案，服务端 RoomError 的 message 优先。
import type { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { msg } from "gt-react";

import { errorDisplayMessage } from "@t4tools/client-runtime/errors";
import { m } from "../../i18n/messages";

export function roomCommandFailure<A, E>(result: AsyncResult.AsyncResult<A, E>): string | null {
  if (result._tag !== "Failure") return null;
  return errorDisplayMessage(Cause.squash(result.cause), m) ?? m(msg("The room request failed."));
}
