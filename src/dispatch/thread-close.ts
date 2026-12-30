import { appGithub, RETRY, Unanswered } from "./app-github.ts";
import { CLOSE_THREAD_MUTATION, isClosed, isForbidden } from "./core/thread-post.ts";
import type { Deps } from "./deps.ts";

/** スレッドを閉じる。push もできるトークンを作るので、呼び出しはこの 1 つだけにし、トークンを外に渡さない */
export async function closeThread(
  env: Env,
  d: Deps,
  { thread, attempts }: { thread: string; attempts: number },
): Promise<void> {
  const { ask } = await appGithub(env, attempts, d, "thread-close");
  const variables = { id: thread };
  const { verdict, body } = await ask("POST /graphql", { query: CLOSE_THREAD_MUTATION, variables });
  if (verdict.kind !== "ok") throw new Unanswered(verdict);
  if (!isClosed(body)) throw new Unanswered(isForbidden(body) ? { kind: "fatal" } : RETRY);
}
