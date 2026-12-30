import type { GithubClient } from "../github/client.ts";
import { labelNames, type GithubVerdict, type LabelSync } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { notConfigured, REPOSITORY, type WriteOutcome } from "./write.ts";

type Step = { request: () => ReturnType<GithubClient["request"]>; removing: boolean };

/**
 * 外す前の呼び出し。付けるのが先、外すのが後（core/dispatch.ts の LabelSync）。付けるものが無い写し（終わった Issue から番のラベルを
 * 外す）は、付いているラベルを先に読む（外す一覧は 5 つあり、付いていないものまで 1 つずつ呼ぶと書く手の印の期限を超えうる）
 */
function firstStep(
  client: GithubClient,
  issue: { owner: string; repo: string; issue_number: number },
  sync: LabelSync,
): Step | null {
  if (sync.add.length > 0) {
    const labels = sync.add;
    return {
      removing: false,
      request: () =>
        client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", {
          ...issue,
          labels,
        }),
    };
  }
  if (sync.remove.length === 0) return null;
  return {
    removing: false,
    request: () =>
      client.request("GET /repos/{owner}/{repo}/issues/{issue_number}/labels", {
        ...issue,
        per_page: 100,
      }),
  };
}

export async function syncLabels(
  env: Env,
  sync: LabelSync,
  attempts: number,
  d: Deps,
): Promise<WriteOutcome> {
  const token = await writeTokenFor(env, d, "labels");
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) return notConfigured();
  const { client, repo } = writeClient(env, token, d);
  const issue = { ...repo, issue_number: sync.issue };
  let httpStatus: number | null = null;
  // 付けた後に Issue に付いているラベル（POST の答え。付けるものが無ければ GET の答え）。読めなければ null（外す一覧を絞らない）
  let present: string[] | null = null;
  const run = async ({ request, removing }: Step): Promise<GithubVerdict> => {
    const answer = await githubCall(d, request, attempts, removing);
    if (!removing && answer.verdict.kind === "ok") present = labelNames(answer.body);
    // 外すラベルが無い 404 は成功に数えるので、残す状態は前の呼び出し（付けたとき）のものにする
    if (!(removing && answer.status === 404) || httpStatus === null) httpStatus = answer.status;
    return answer.verdict;
  };
  const first = firstStep(client, issue, sync);
  let verdict: GithubVerdict = first === null ? { kind: "ok" } : await run(first);
  // 外すのは、付けた後にまだ付いているものだけ（外す一覧は 4 つまであり、1 つずつ呼ぶと書く手の印の期限を超えうる）
  const remove = present === null ? sync.remove : sync.remove.filter((l) => present?.includes(l));
  for (const name of remove) {
    if (verdict.kind !== "ok") break;
    verdict = await run({
      removing: true,
      request: () =>
        client.request("DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}", {
          ...issue,
          name,
        }),
    });
  }
  return { verdict, detail: "written", httpStatus, graphql: null };
}
