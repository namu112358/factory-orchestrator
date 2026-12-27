/**
 * PR が持ち主の Approve を待つかを判定し、App の名前でチェックを書く頼みの受け手（積むのは受け口。判定は core/approval.ts）
 */
import { isShadow } from "../director/contract.ts";
import { exceptionReason } from "../flow/core/change-class.ts";
import type { ApprovalCheckRequest } from "../github/core/approval-check.ts";
import { namingOf } from "../repository/naming.ts";
import { chosenMergeMode } from "../repository/repository.ts";
import {
  alreadyAnswered,
  APPROVAL_CHECK_NAME,
  APPROVAL_QUERY,
  approvalCheckRun,
  approvalPullOf,
  EXCEPTION_LIST,
  judged,
  listChange,
  type Rule,
  waitingReason,
} from "./core/approval.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict, writeResult } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { notConfigured, REPOSITORY } from "./write.ts";

/** 書いた後に読み直して、答えが替わっていれば書き直す回数。これでも替わり続ければ、後で受け直す */
const PASSES = 2;

const RETRY: GithubVerdict = { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS };

/** GitHub に聞けなかった（やり直すかは verdict が決める） */
class Unanswered extends Error {
  readonly verdict: GithubVerdict;
  constructor(verdict: GithubVerdict) {
    super("GitHub に聞けませんでした");
    this.verdict = verdict;
  }
}

/**
 * Merge Mode を選んでいないリポジトリと、影では書かない。上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる
 * （チェックが付かなければ、Mergify は持ち主を待つ）
 */
export async function handleApprovalCheck(
  message: Message<unknown>,
  request: ApprovalCheckRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  const { pr } = request;
  const mode = chosenMergeMode(env);
  if (mode === undefined || isShadow(env.DIRECTOR_MODE)) {
    message.ack();
    return;
  }
  let verdict: GithubVerdict = { kind: "ok" };
  try {
    const github = await githubFor(env, pr, message.attempts, d);
    await settle(github, { mode, base: namingOf(env).baseBranch }, request);
  } catch (error) {
    console.error("承認の要否を確かめられませんでした", pr, error);
    verdict = error instanceof Unanswered ? error.verdict : RETRY;
  }
  const result = writeResult(verdict, "written", message.attempts);
  console.log("承認の要否の確かめ", { pr, result, attempts: message.attempts });
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  if (result === "gave-up") console.error("承認の要否を書くのをあきらめました", pr);
  message.ack();
}

type Answer = { verdict: GithubVerdict; body: unknown };

type Github = {
  /** 2xx でなければ Unanswered を投げる。ファイルの 404 は null */
  compare: (base: string, head: string) => Promise<unknown>;
  file: (path: string, ref: string) => Promise<string | null>;
  /** 同じ答えのチェックが、この App の名前でもう付いているか */
  has: (answer: Judged) => Promise<boolean>;
  read: () => Promise<Answer>;
  write: (sha: string, reason: string | undefined) => Promise<Answer>;
};

async function githubFor(env: Env, pr: number, attempts: number, d: Deps): Promise<Github> {
  // 個人のトークンではチェックを書けないので倒さない。App のトークンを作れなければ、投げて受け直す
  const appOnly = { ...env, GITHUB_WRITE_TOKEN: undefined };
  const token = await writeTokenFor(appOnly as unknown as Env, d, "approval");
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? ""))
    throw new Unanswered(notConfigured().verdict);
  const { client, repo } = writeClient(env, token, d);
  const ask = (route: string, params: object) =>
    githubCall(d, () => client.request(route, { ...repo, ...params }), attempts);
  const variables = { owner: repo.owner, name: repo.repo, number: pr };
  return {
    read: () => ask("POST /graphql", { query: APPROVAL_QUERY, variables }),
    has: async ({ sha, reason }) => {
      const found = await ask("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", {
        ref: sha,
        check_name: APPROVAL_CHECK_NAME,
        per_page: 100,
      });
      return alreadyAnswered(bodyOf(found), {
        appId: (env as { GITHUB_APP_ID?: string }).GITHUB_APP_ID,
        reason,
      });
    },
    write: (sha, reason) =>
      ask("POST /repos/{owner}/{repo}/check-runs", approvalCheckRun(sha, reason)),
    compare: async (base, head) =>
      bodyOf(
        await ask("GET /repos/{owner}/{repo}/compare/{basehead}", {
          basehead: `${base}...${head}`,
        }),
      ),
    file: async (path, ref) => {
      const mediaType = { format: "raw" };
      const found = await ask("GET /repos/{owner}/{repo}/contents/{path}", {
        path,
        ref,
        mediaType,
      });
      return found.status === 404 ? null : textOf(bodyOf(found));
    },
  };
}

function bodyOf({ verdict, body }: Answer): unknown {
  if (verdict.kind !== "ok") throw new Unanswered(verdict);
  return body;
}

/** Octokit は、JSON の形で返ったファイルを読み解いてしまう */
const textOf = (body: unknown): string => (typeof body === "string" ? body : JSON.stringify(body));

/** PR が、複雑度の例外の一覧を増やしたので待たせる理由 */
async function listReason(github: Github, base: string, head: string): Promise<string | undefined> {
  const change = listChange(await github.compare(base, head));
  if (change === null) throw new Unanswered(RETRY);
  if (!change.touched) return undefined;
  const before = await github.file(EXCEPTION_LIST, change.from);
  return exceptionReason(before, await github.file(EXCEPTION_LIST, head), change.renamed);
}

type Judged = { sha: string; reason: string | undefined };

/** 今の答え。判定しない PR なら null。読めた頭の commit を seen に残す */
async function answerNow(
  github: Github,
  rule: Rule,
  seen: { sha: string },
): Promise<Judged | null> {
  const pull = approvalPullOf(bodyOf(await github.read()));
  if (pull === null) throw new Unanswered(RETRY);
  if (!judged(pull)) return null;
  const sha = pull.headRefOid;
  seen.sha = sha;
  return { sha, reason: waitingReason(pull, rule) ?? (await listReason(github, rule.base, sha)) };
}

/** 書いた後にもう一度読む。読んでから書くまでに本文が替わると、後の頼みの neutral を、先の頼みの success が上書きするため */
async function writeUntilSame(
  github: Github,
  rule: Rule,
  { seen, recheck }: { seen: { sha: string }; recheck: boolean },
): Promise<void> {
  let now = await answerNow(github, rule, seen);
  if (recheck && now !== null && (await github.has(now))) return;
  for (let pass = 0; now !== null; pass++) {
    if (pass === PASSES) throw new Unanswered(RETRY);
    bodyOf(await github.write(now.sha, now.reason));
    const next = await answerNow(github, rule, seen);
    if (next?.sha === now.sha && next.reason === now.reason) return;
    now = next;
  }
}

/** 確かめ終えずに抜けるときは、前に書いた success を残さないように neutral を書く */
async function settle(
  github: Github,
  rule: Rule,
  { sha, recheck = false }: ApprovalCheckRequest,
): Promise<void> {
  const seen = { sha };
  try {
    await writeUntilSame(github, rule, { seen, recheck });
  } catch (error) {
    const { verdict } = await github.write(seen.sha, "区分を確かめられなかった");
    throw verdict.kind === "retry" ? new Unanswered(verdict) : error;
  }
}
