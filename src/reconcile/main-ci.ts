import type { MainCiRequest } from "../github/core/main-ci-request.ts";
import { readBranchCi } from "../github/core/observe.ts";
import { GithubApiError, type GithubReader } from "../github/reader.ts";
import { namingOf } from "../repository/naming.ts";
import { decideMainCi, type MainCiDecision } from "./core/main-ci.ts";
import type { ReconcileEnv } from "./sweep.ts";

function requestsOf(decision: MainCiDecision): MainCiRequest[] {
  if (decision.kind === "create") {
    const { sha, title, body } = decision;
    return [{ kind: "main-ci-issue", action: "create", sha, title, body }];
  }
  if (decision.kind === "close") {
    return decision.issues.map((issue) => ({ kind: "main-ci-issue", action: "close", issue }));
  }
  return [];
}

/**
 * 毎時の突き合わせで、土台のブランチの頭の commit の CI を 1 回読み、Issue を作る・閉じる頼みを GitHub への写しのキューに積む
 * （書くのは写しの受け手。影なら受け手が書かずに捨てる）。open は同じ回の開いている Issue の一覧から読んだもの。
 * 読めない・積めないときは記録だけ残して、突き合わせは止めない
 */
export async function checkMainCi(
  env: ReconcileEnv,
  reader: GithubReader,
  open: readonly number[],
  now: number,
): Promise<void> {
  const naming = namingOf(env);
  let json: unknown;
  try {
    ({ data: json } = await reader.client.request(
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
      { ...reader.repository, ref: naming.baseBranch, per_page: 100 },
    ));
  } catch (error) {
    if (!(error instanceof GithubApiError)) throw error;
    console.error("土台のブランチの CI を読めませんでした", error.message);
    return;
  }
  const decision = decideMainCi(
    { branch: naming.baseBranch, ...readBranchCi(json, naming), open },
    now,
  );
  const requests = requestsOf(decision);
  if (requests.length > 0) {
    try {
      await env.GITHUB_SYNC_QUEUE.sendBatch(requests.map((body) => ({ body })));
    } catch (error) {
      console.error("土台のブランチの CI の Issue の頼みを積めませんでした", decision.kind, error);
    }
  }
}
