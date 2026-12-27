/**
 * 決まりと auto_merge_conditions を満たした PR を、Trunk の列に入れる（Trunk Auto Merge）。合図は PR のコメントにする
 * （API には Trunk の鍵が要り、鍵は組織の全部のリポジトリに効くため）
 */
import { entering, type Verdict } from "../github/core/merge-protections.ts";
import { allPages } from "../github/pull-verdict.ts";
import { usesTrunkAutoMerge } from "../repository/repository.ts";
import { appGithub, Unanswered } from "./app-github.ts";
import { alreadyAsked, enqueueComment, stillAt } from "./core/trunk-enqueue.ts";
import type { Deps } from "./deps.ts";

const COMMENTS = "/repos/{owner}/{repo}/issues/{issue_number}/comments";

type Ask = (route: string, params: object) => Promise<unknown>;

async function enqueue(
  answer: Ask,
  appId: string | undefined,
  { sha, number }: { sha: string; number: number },
): Promise<void> {
  const at = { issue_number: number };
  const comments = await allPages(
    async (query) => (await answer(`GET ${COMMENTS}`, { ...query, ...at })) as unknown[],
  );
  if (alreadyAsked(comments, appId, sha)) return;
  const pull = await answer("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
    pull_number: number,
  });
  if (stillAt(pull, sha)) await answer(`POST ${COMMENTS}`, { ...at, body: enqueueComment(sha) });
}

/** verdict は、sha を頭に持つ開いている PR の、今の判定。PR が無ければ null */
export async function enqueueReady(
  env: Env,
  attempts: number,
  d: Deps,
  { sha, verdict }: { sha: string; verdict: Verdict | null },
): Promise<void> {
  const numbers = verdict !== null && usesTrunkAutoMerge(env) ? entering(verdict) : [];
  if (numbers.length === 0) return;
  const { ask, appId } = await appGithub(env, attempts, d, "pull");
  const answer: Ask = async (route, params) => {
    const { verdict: answered, body } = await ask(route, params);
    if (answered.kind !== "ok") throw new Unanswered(answered);
    return body;
  };
  for (const number of numbers) await enqueue(answer, appId, { sha, number });
}
