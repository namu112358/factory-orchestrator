import { isShadow } from "../director/contract.ts";
import {
  DEPLOY_ISSUE_LABEL,
  type DeployIssueRequest,
  deployIssues,
  isDeployIssueRequest,
} from "../github/core/deploy-issue-request.ts";
import {
  isMainCiRequest,
  MAIN_CI_LABEL,
  mainCiIssues,
  type MainCiRequest,
} from "../github/core/main-ci-request.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict, writeResult } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { REPOSITORY } from "./write.ts";

type IssueRequest = MainCiRequest | DeployIssueRequest;
type CloseRequest = Extract<MainCiRequest, { action: "close" }>;
type CreateRequest = Exclude<IssueRequest, CloseRequest>;

export const isAutoIssueRequest = (x: unknown): x is IssueRequest =>
  isMainCiRequest(x) || isDeployIssueRequest(x);

const isClose = (request: IssueRequest): request is CloseRequest =>
  request.kind === "main-ci-issue" && request.action === "close";

/** 頼みの種類ごとの、記録に出す名前と、作る前に開いている Issue を読む範囲・見分け方 */
const KINDS = {
  "main-ci-issue": {
    name: "土台の CI の Issue",
    label: MAIN_CI_LABEL,
    query: { labels: MAIN_CI_LABEL },
    pages: 1,
    ours: mainCiIssues,
  },
  // 優先度を付け替えられても見つけるために、ラベルで絞らない。新しい順なので、上限より古い Issue だけは見落として作り直す
  "deploy-issue": {
    name: "配った後の見張りの Issue",
    label: DEPLOY_ISSUE_LABEL,
    query: {},
    pages: 5,
    ours: deployIssues,
  },
} as const;

const PER_PAGE = 100;

/**
 * 土台のブランチの CI の落ち（src/reconcile/main-ci.ts）と、配った後の見張りで、オーケストレーターが Issue を作る・閉じる頼みの受け手。
 * 影のときは書かずに捨てる。作る前に、自動で作った開いている Issue をもう一度読み、あれば作らない（遅れて受け直した頼みや、
 * 次の回の頼みと重ねて作らないため）。上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる。結果はログに残す
 * （D1 の github_writes の kind は CHECK で label・ready に限られる）
 */
export async function handleAutoIssue(
  message: Message<unknown>,
  request: IssueRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  const { name } = KINDS[request.kind];
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、Issue の頼みを書かずに捨てます", name, request);
    message.ack();
    return;
  }
  let verdict: GithubVerdict;
  let detail: "written" | "unchanged" = "written";
  try {
    ({ verdict, detail } = await write(env, request, message.attempts, d));
  } catch (error) {
    console.error("Issue を書けませんでした", name, error);
    verdict = { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS };
  }
  const result = writeResult(verdict, detail, message.attempts);
  console.log("Issue の頼み", name, {
    ...(isClose(request)
      ? { action: "close", issue: request.issue }
      : { action: "create", issue: null }),
    result,
    attempts: message.attempts,
  });
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  if (result === "gave-up") console.error("Issue を書くのをあきらめました", name, message.id);
  message.ack();
}

type Query = { state: "open"; labels?: string; per_page: number; page: number };

/** 自動で作った開いている Issue があるか。読めなければ、その答えで止める（無いと読んで重ねて作らないため） */
async function openIssue(
  { query, pages, ours }: (typeof KINDS)[IssueRequest["kind"]],
  read: (query: Query) => Promise<{ verdict: GithubVerdict; body: unknown }>,
): Promise<{ verdict: GithubVerdict; found: boolean }> {
  for (let page = 1; page <= pages; page++) {
    const { verdict, body } = await read({ ...query, state: "open", per_page: PER_PAGE, page });
    if (verdict.kind !== "ok") return { verdict, found: false };
    if (ours(body).length > 0) return { verdict, found: true };
    if (!Array.isArray(body) || body.length < PER_PAGE) break;
  }
  return { verdict: { kind: "ok" }, found: false };
}

type Written = { verdict: GithubVerdict; detail: "written" | "unchanged" };
type Target = ReturnType<typeof writeClient> & { attempts: number; d: Deps };

async function write(env: Env, request: IssueRequest, attempts: number, d: Deps): Promise<Written> {
  const token = await writeTokenFor(env, d, "issue");
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) {
    console.error("GitHub の書き込みのトークンかリポジトリの名前が置かれていません");
    return { verdict: { kind: "fatal" }, detail: "written" };
  }
  const target = { ...writeClient(env, token, d), attempts, d };
  return isClose(request) ? closeIssue(target, request) : createIssue(target, request);
}

async function closeIssue(
  { client, repo, attempts, d }: Target,
  request: CloseRequest,
): Promise<Written> {
  const { verdict } = await githubCall(
    d,
    () =>
      client.request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", {
        ...repo,
        issue_number: request.issue,
        state: "closed",
        state_reason: "completed",
      }),
    attempts,
  );
  return { verdict, detail: "written" };
}

async function createIssue(
  { client, repo, attempts, d }: Target,
  request: CreateRequest,
): Promise<Written> {
  const kind = KINDS[request.kind];
  const open = await openIssue(kind, (query) =>
    githubCall(
      d,
      () => client.request("GET /repos/{owner}/{repo}/issues", { ...repo, ...query }),
      attempts,
    ),
  );
  if (open.verdict.kind !== "ok") return { verdict: open.verdict, detail: "written" };
  if (open.found) return { verdict: open.verdict, detail: "unchanged" };
  const { verdict } = await githubCall(
    d,
    () =>
      client.request("POST /repos/{owner}/{repo}/issues", {
        ...repo,
        title: request.title,
        body: request.body,
        labels: [kind.label],
      }),
    attempts,
  );
  return { verdict, detail: "written" };
}
