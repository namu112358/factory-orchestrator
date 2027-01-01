import { type DependentsRequest, dependentsOf } from "../github/core/dependents.ts";
import { directorOf } from "../repository/scope.ts";
import type { GithubVerdict } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { githubCall } from "./github-call.ts";
import { settleWrite, writeTarget } from "./issue-write.ts";

const PER_PAGE = 100;

type Target = NonNullable<Awaited<ReturnType<typeof writeTarget>>>;

type Outcome = { verdict: GithubVerdict; reason: string };

/** 読めなければ、そのときの結果 */
async function readDependents(
  { client, repo }: Target,
  closed: number,
  { attempts, d }: { attempts: number; d: Deps },
): Promise<{ issues: number[] } | Outcome> {
  const issues: number[] = [];
  for (let page = 1; ; page++) {
    const query = { ...repo, issue_number: closed, per_page: PER_PAGE, page };
    const answer = await githubCall(
      d,
      () =>
        client.request(
          "GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocking",
          query,
        ),
      attempts,
    );
    if (answer.verdict.kind !== "ok") return { verdict: answer.verdict, reason: "read-failed" };
    const found = dependentsOf(answer.body, `${repo.owner}/${repo.repo}`);
    if (found === null) return { verdict: { kind: "fatal" }, reason: "bad-shape" };
    issues.push(...found.issues);
    if (found.count < PER_PAGE) return { issues };
  }
}

/**
 * 閉じた Issue を前提にしている Issue を、見直しに積む頼みの受け手（積むのは受け口）。始めてよいか（残りの前提・人の番・枠・
 * 影）は、見直しが決める。上限と 5xx は受け直し、ほかの失敗はあきらめて毎時の突き合わせに任せる
 */
export async function handleDependents(
  message: Message<unknown>,
  { closed }: DependentsRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  const work = { name: "閉じた前提を待っていた Issue を見直す", about: { closed } };
  await settleWrite(message, work, async () => {
    const target = await writeTarget(env, d, "issue");
    if (target === null) return { verdict: { kind: "fatal" }, reason: "not-configured" };
    const found = await readDependents(target, closed, { attempts: message.attempts, d });
    if (!("issues" in found)) return found;
    for (const issue of found.issues) {
      // 配送の ID を伝言の ID から作り、途中で失敗して受け直したときに、もう届いた分を捨てさせる
      const deliveryId = `dependents:${message.id}:${issue}`;
      await directorOf(env).receive({ deliveryId, issue, event: null });
    }
    return { verdict: { kind: "ok" }, reason: found.issues.length > 0 ? "signaled" : "none" };
  });
}
