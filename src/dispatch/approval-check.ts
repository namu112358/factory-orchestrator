/**
 * PR が持ち主の Approve を待つかを判定し、App の名前でチェックを書く頼みの受け手（積むのは受け口。判定は core/approval.ts）
 */
import { isShadow } from "../director/contract.ts";
import { type ApprovalMode, exceptionReason } from "../flow/core/change-class.ts";
import { APPROVAL_CHECK_NAME } from "../flow/core/rules.ts";
import type { ApprovalCheckRequest } from "../github/core/approval-check.ts";
import type { Naming } from "../repository/core/naming.ts";
import { namingOf } from "../repository/naming.ts";
import { checksApproval, chosenApprovalMode } from "../repository/repository.ts";
import { appGithub, RETRY, Unanswered } from "./app-github.ts";
import {
  alreadyAnswered,
  APPROVAL_QUERY,
  approvalCheckRun,
  type ApprovalPull,
  approvalPullOf,
  byRoutine,
  EXCEPTION_LIST,
  judged,
  listChange,
  waitingReason,
} from "./core/approval.ts";
import { type GithubVerdict, writeResult } from "./core/dispatch.ts";
import { issueOfBranch } from "./core/open-pull.ts";
import {
  type Compared,
  comparedOf,
  protectedReason,
  type Protection,
} from "./core/protected-paths.ts";
import type { Deps } from "./deps.ts";
import { protectionIn } from "./protected-paths.ts";
import { askReviewOnce } from "./review-ask.ts";

/** 書いた後に読み直して、答えが替わっていれば書き直す回数。これでも替わり続ければ、後で受け直す */
const PASSES = 2;

/** mode: 選んでいなければ undefined（settings が壊れて読めないときだけ、ここまで来る） */
type Rules = { mode: ApprovalMode | undefined; naming: Naming; protection: Protection };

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
  if (!checksApproval(env) || isShadow(env.DIRECTOR_MODE)) {
    message.ack();
    return;
  }
  let verdict: GithubVerdict;
  try {
    verdict = await judgeAndAsk(request, env, d, message.attempts);
  } catch (error) {
    console.error("承認の要否を確かめるか、レビューを頼むのに失敗しました", pr, error);
    verdict = error instanceof Unanswered ? error.verdict : RETRY;
  }
  const result = writeResult(verdict, "written", message.attempts);
  console.log("承認の要否の確かめ", { pr, result, attempts: message.attempts });
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  if (result === "gave-up")
    console.error("承認の要否を書くか、レビューを頼むのをあきらめました", pr);
  message.ack();
}

/** 答えを書いてから頼む。依頼に失敗しても、書いた答えは settle の neutral で上書きされない */
async function judgeAndAsk(
  request: ApprovalCheckRequest,
  env: Env,
  d: Deps,
  attempts: number,
): Promise<GithubVerdict> {
  const { pr } = request;
  const github = await githubFor(env, pr, attempts, d);
  const rules = {
    mode: chosenApprovalMode(env),
    naming: namingOf(env),
    protection: protectionIn(env),
  };
  const issue = (await settle(github, rules, request))?.askFor ?? null;
  return issue === null ? { kind: "ok" } : await askReviewOnce(env, d, { issue, pr, attempts });
}

type Answer = { verdict: GithubVerdict; body: unknown };

type Github = {
  /** 2xx でなければ Unanswered を投げる。ファイルの 404 は null */
  compare: (base: string, head: string) => Promise<Compared>;
  file: (path: string, ref: string) => Promise<string | null>;
  /** 同じ答えのチェックが、この App の名前でもう付いているか */
  has: (answer: Judged) => Promise<boolean>;
  read: () => Promise<Answer>;
  write: (sha: string, reason: string | undefined) => Promise<Answer>;
};

async function githubFor(env: Env, pr: number, attempts: number, d: Deps): Promise<Github> {
  const { ask, repo, appId } = await appGithub(env, attempts, d);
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
        appId,
        reason,
      });
    },
    write: (sha, reason) =>
      ask("POST /repos/{owner}/{repo}/check-runs", approvalCheckRun(sha, reason)),
    compare: async (base, head) => {
      const basehead = `${base}...${head}`;
      const compared = comparedOf(
        bodyOf(await ask("GET /repos/{owner}/{repo}/compare/{basehead}", { basehead })),
      );
      if (compared === null) throw new Unanswered(RETRY);
      return compared;
    },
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
  if (!change.touched) return undefined;
  const before = await github.file(EXCEPTION_LIST, change.from);
  return exceptionReason(before, await github.file(EXCEPTION_LIST, head), change.renamed);
}

/** askFor: 変えさせないファイルで待つ、Issue のブランチの PR なら、その Issue（回の持ち主にレビューを頼む） */
type Judged = { sha: string; reason: string | undefined; askFor?: number | null };

/** AI の回の PR が、変えさせないファイルを変えたか、その設定を読めないので待たせる理由 */
async function guardReason(
  github: Github,
  { protection, naming }: Rules,
  pull: ApprovalPull,
): Promise<string | undefined> {
  if (!byRoutine(pull, naming)) return undefined;
  const compared =
    protection.paths.length === 0 ? null : await github.compare(pull.baseRefName, pull.headRefOid);
  return protectedReason(protection, compared);
}

/** 読めた頭の commit と、確かめ終えられなければ neutral を書いてよいか */
type Seen = { sha: string; writable: boolean };

/** 今の答え。判定しない PR なら null。読めた頭の commit を seen に残す */
async function answerNow(github: Github, rules: Rules, seen: Seen): Promise<Judged | null> {
  const pull = approvalPullOf(bodyOf(await github.read()));
  if (pull === null) throw new Unanswered(RETRY);
  if (!judged(pull)) return null;
  const sha = pull.headRefOid;
  seen.sha = sha;
  // ほかの理由より先に見て、当たったファイルを必ず理由に出す
  const guarded = await guardReason(github, rules, pull);
  if (guarded !== undefined) {
    seen.writable = true;
    return { sha, reason: guarded, askFor: issueOfBranch(pull.headRefName, rules.naming) };
  }
  if (rules.mode === undefined) return null;
  const { baseBranch: base } = rules.naming;
  const waiting = waitingReason(pull, { mode: rules.mode, base });
  return { sha, reason: waiting ?? (await listReason(github, base, sha)) };
}

const sameAnswer = (next: Judged | null, { sha, reason }: Judged): boolean =>
  next?.sha === sha && next.reason === reason;

/**
 * 付いている答えを返す（判定しない PR なら null）。書いた後にもう一度読む。読んでから書くまでに本文が替わると、後の頼みの neutral を、
 * 先の頼みの success が上書きするため
 */
async function writeUntilSame(
  github: Github,
  rules: Rules,
  { seen, recheck }: { seen: Seen; recheck: boolean },
): Promise<Judged | null> {
  let now = await answerNow(github, rules, seen);
  if (recheck && now !== null && (await github.has(now))) return now;
  for (let pass = 0; pass < PASSES; pass++) {
    if (now === null) return null;
    bodyOf(await github.write(now.sha, now.reason));
    const next = await answerNow(github, rules, seen);
    if (sameAnswer(next, now)) return now;
    now = next;
  }
  if (now !== null) throw new Unanswered(RETRY);
  return null;
}

/**
 * 確かめ終えずに抜けるときは、前に書いた success を残さないように neutral を書く。Merge Mode を読めないときは、AI の回の PR と
 * 分かるまで書かない（ほかの PR には何も書かない）
 */
async function settle(
  github: Github,
  rules: Rules,
  { sha, recheck = false }: ApprovalCheckRequest,
): Promise<Judged | null> {
  const seen = { sha, writable: rules.mode !== undefined };
  try {
    return await writeUntilSame(github, rules, { seen, recheck });
  } catch (error) {
    if (!seen.writable) throw error;
    const { verdict } = await github.write(seen.sha, "区分を確かめられなかった");
    throw verdict.kind === "retry" ? new Unanswered(verdict) : error;
  }
}
