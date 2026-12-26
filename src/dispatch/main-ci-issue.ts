import { isShadow } from "../director/contract.ts";
import { MAIN_CI_LABEL, mainCiIssues, type MainCiRequest } from "../github/core/main-ci-request.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict, writeResult } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { REPOSITORY } from "./write.ts";

/**
 * 土台のブランチの CI の落ちで、オーケストレーターが Issue を作る・閉じる頼みの受け手（積むのは毎時の突き合わせ。src/reconcile/main-ci.ts）。
 * 影のときは書かずに捨てる。作る前に、自動で作った開いている Issue をもう一度読み、あれば作らない（遅れて受け直した頼みや、
 * 次の回の頼みと重ねて作らないため）。上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる。結果はログに残す
 * （D1 の github_writes の kind は CHECK で label・ready に限られる）
 */
export async function handleMainCiIssue(
  message: Message<unknown>,
  request: MainCiRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、土台の CI の Issue を書かずに捨てます", request);
    message.ack();
    return;
  }
  let verdict: GithubVerdict;
  let detail: "written" | "unchanged" = "written";
  try {
    ({ verdict, detail } = await write(env, request, message.attempts, d));
  } catch (error) {
    console.error("土台の CI の Issue を書けませんでした", error);
    verdict = { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS };
  }
  const result = writeResult(verdict, detail, message.attempts);
  const issue = request.action === "close" ? request.issue : null;
  console.log("土台の CI の Issue の頼み", {
    action: request.action,
    issue,
    result,
    attempts: message.attempts,
  });
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  if (result === "gave-up")
    console.error("土台の CI の Issue を書くのをあきらめました", message.id);
  message.ack();
}

async function write(
  env: Env,
  request: MainCiRequest,
  attempts: number,
  d: Deps,
): Promise<{ verdict: GithubVerdict; detail: "written" | "unchanged" }> {
  const token = await writeTokenFor(env, d, "issue");
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) {
    console.error("GitHub の書き込みのトークンかリポジトリの名前が置かれていません");
    return { verdict: { kind: "fatal" }, detail: "written" };
  }
  const { client, repo } = writeClient(env, token, d);
  if (request.action === "close") {
    const close = request.issue;
    const call = await githubCall(
      d,
      () =>
        client.request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", {
          ...repo,
          issue_number: close,
          state: "closed",
          state_reason: "completed",
        }),
      attempts,
    );
    return { verdict: call.verdict, detail: "written" };
  }
  const open = await githubCall(
    d,
    () =>
      client.request("GET /repos/{owner}/{repo}/issues", {
        ...repo,
        state: "open",
        labels: MAIN_CI_LABEL,
        per_page: 100,
      }),
    attempts,
  );
  if (open.verdict.kind !== "ok") return { verdict: open.verdict, detail: "written" };
  if (mainCiIssues(open.body).length > 0) return { verdict: { kind: "ok" }, detail: "unchanged" };
  const call = await githubCall(
    d,
    () =>
      client.request("POST /repos/{owner}/{repo}/issues", {
        ...repo,
        title: request.title,
        body: request.body,
        labels: [MAIN_CI_LABEL],
      }),
    attempts,
  );
  return { verdict: call.verdict, detail: "written" };
}
