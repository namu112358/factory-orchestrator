/**
 * 決まりと auto_merge_conditions を満たした PR を、Trunk の列に入れる（Trunk Auto Merge）。合図は PR のコメントにする
 * （API には Trunk の鍵が要り、鍵は組織の全部のリポジトリに効くため）
 */
import { entering, type Verdict } from "../github/core/merge-protections.ts";
import { allPages } from "../github/pull-verdict.ts";
import { usesTrunkAutoMerge } from "../repository/repository.ts";
import { appGithub, Unanswered } from "./app-github.ts";
import { alreadyAsked, enqueueComment } from "./core/trunk-enqueue.ts";
import type { Deps } from "./deps.ts";

/** verdict は、sha を頭に持つ開いている PR の、今の判定。PR が無ければ null */
export async function enqueueReady(
  env: Env,
  attempts: number,
  d: Deps,
  { sha, verdict }: { sha: string; verdict: Verdict | null },
): Promise<void> {
  const pulls = verdict !== null && usesTrunkAutoMerge(env) ? entering(verdict) : [];
  if (pulls.length === 0) return;
  const { ask, appId } = await appGithub(env, attempts, d, "pull");
  const answer = async (route: string, params: object): Promise<unknown> => {
    const { verdict: written, body } = await ask(route, params);
    if (written.kind !== "ok") throw new Unanswered(written);
    return body;
  };
  for (const issue_number of pulls) {
    const comments = "/repos/{owner}/{repo}/issues/{issue_number}/comments";
    const before = await allPages(
      async (query) => (await answer(`GET ${comments}`, { ...query, issue_number })) as unknown[],
    );
    if (alreadyAsked(before, appId, sha)) continue;
    await answer(`POST ${comments}`, { issue_number, body: enqueueComment(sha) });
  }
}
