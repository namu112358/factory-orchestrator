import type { UnblockedRequest } from "../github/core/dependencies-event.ts";
import { directorOf } from "../repository/scope.ts";
import { settleWrite } from "./issue-write.ts";

/** 前提を外された Issue を見直しに積む頼みの受け手。始めてよいか（残りの前提・人の番・枠・影）は、見直しが決める */
export async function handleUnblocked(
  message: Message<unknown>,
  { issue }: UnblockedRequest,
  env: Env,
): Promise<void> {
  await settleWrite(
    message,
    { name: "前提の外れた Issue を見直す", about: { issue } },
    async () => {
      // 配送の ID を伝言の ID から作り、届いたのに答えを受け取れずに受け直した分を捨てさせる
      const deliveryId = `unblocked:${message.id}`;
      await directorOf(env).receive({ deliveryId, issue, event: null });
      return { verdict: { kind: "ok" }, reason: "signaled" };
    },
  );
}
