import { isShadow } from "../director/contract.ts";
import { MAIN_CI_LABEL, mainCiIssues, type MainCiRequest } from "../github/core/main-ci-request.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict, writeResult } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { githubCall, githubHeaders } from "./github-call.ts";
import { REPOSITORY } from "./write.ts";

/**
 * 土台のブランチの CI の落ちで、係が Issue を作る・閉じる頼みの受け手（積むのは毎時の突き合わせ。src/reconcile/main-ci.ts）。
 * 影のときは書かずに捨てる。作る前に、係が作った開いている Issue をもう一度読み、あれば作らない（遅れて受け直した頼みや、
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
  const token = env.GITHUB_WRITE_TOKEN;
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) {
    console.error("GitHub の書き込みのトークンかリポジトリの名前が置かれていません");
    return { verdict: { kind: "fatal" }, detail: "written" };
  }
  const issues = `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}/issues`;
  const headers = githubHeaders(token);
  const json = { ...headers, "content-type": "application/json" };
  if (request.action === "close") {
    const call = await githubCall(
      d,
      `${issues}/${request.issue}`,
      {
        method: "PATCH",
        headers: json,
        body: JSON.stringify({ state: "closed", state_reason: "completed" }),
      },
      attempts,
    );
    return { verdict: call.verdict, detail: "written" };
  }
  const open = await githubCall(
    d,
    `${issues}?state=open&labels=${encodeURIComponent(MAIN_CI_LABEL)}&per_page=100`,
    { method: "GET", headers },
    attempts,
  );
  if (open.verdict.kind !== "ok") return { verdict: open.verdict, detail: "written" };
  if (mainCiIssues(open.body).length > 0) return { verdict: { kind: "ok" }, detail: "unchanged" };
  const call = await githubCall(
    d,
    issues,
    {
      method: "POST",
      headers: json,
      body: JSON.stringify({ title: request.title, body: request.body, labels: [MAIN_CI_LABEL] }),
    },
    attempts,
  );
  return { verdict: call.verdict, detail: "written" };
}
