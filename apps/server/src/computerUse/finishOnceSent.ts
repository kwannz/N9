// 职责：调用方离开后，让已经送达助手的请求照常做完；还没送出的请求则立即撤销。
// 边界：只管调用方与请求纤程的关系；何时算“已送出”、超时与终止助手由各 provider 决定。
// 不变量：未送出的请求绝不会在调用方离开后送达；已送出的动作绝不因取消而被拦腰杀掉，
//         否则拖拽会让鼠标键一直按着，粘贴会丢掉用户的剪贴板。
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

export const finishOnceSent = <A, E, R>(
  scope: Scope.Scope,
  request: (onSent: () => void) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    let sent = false;
    return Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(
        Effect.forkIn(
          request(() => {
            sent = true;
          }),
          scope,
        ),
        (running) =>
          restore(Fiber.join(running)).pipe(
            Effect.onInterrupt(() => (sent ? Effect.void : Fiber.interrupt(running))),
          ),
      ),
    );
  });
