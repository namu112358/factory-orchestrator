/**
 * PR が持ち主の Approve を待つかを判定し、App の名前でチェックを書く頼みの受け手（積むのは受け口。判定は core/approval.ts）
 */
import { isShadow, type JudgedPull } from "../director/contract.ts";
import {
  type ApprovalAnswer,
  type ApprovalMode,
  exceptionReason,
} from "../flow/core/change-class.ts";
import { APPROVAL_CHECK_NAME } from "../flow/core/rules.ts";
import type { ApprovalCheckRequest } from "../github/core/approval-check.ts";
import type { Naming } from "../repository/core/naming.ts";
import { namingOf } from "../repository/naming.ts";
import { checksApproval, chosenApprovalMode, repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import { appGithub, RETRY, Unanswered } from "./app-github.ts";
import {
  alreadyAnswered,
  APPROVAL_QUERY,
  approvalCheckRun,
  type ApprovalPull,
  approvalPullOf,
  byRoutine,
  claimedPolicy,
  EXCEPTION_LIST,
  judged,
  listChange,
  remakeQuery,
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
import { isElsewhere, splitIssueOf } from "./core/split-answers.ts";
import type { Deps } from "./deps.ts";
import { protectionIn } from "./protected-paths.ts";
import { askReviewOnce } from "./review-ask.ts";

/** 書いた後に読み直して、答えが替わっていれば書き直す回数。これでも替わり続ければ、後で受け直す */
const PASSES = 2;

/** mode: 選んでいなければ undefined（settings が壊れて読めないときだけ、ここまで来る） */
type Rules = {
  mode: ApprovalMode | undefined;
  naming: Naming;
  protection: Protection;
  repository: string;
  /** 方針の Issue。承認が無い・取り消された・期限が切れた・別のリポジトリのものなら null */
  policyIssue: (id: string) => Promise<number | null>;
  /** 人の名義の PR の作り直しに関わるなら、元の PR の番号。無ければ null */
  remadeFrom: (pull: JudgedPull) => Promise<number | null>;
};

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
    repository: repositoryOf(env),
    policyIssue: (id: string) => policyIssue(env, id, d.now()),
    remadeFrom: (pull: JudgedPull) => directorOf(env).remakeHolding(pull),
  };
  const issue = (await settle(github, rules, request))?.askFor ?? null;
  return issue === null ? { kind: "ok" } : await askReviewOnce(env, d, { issue, pr, attempts });
}

const policyIssue = async (env: Env, id: string, now: number): Promise<number | null> =>
  await env.DB.prepare(
    `SELECT issue FROM policy_approvals
     WHERE id = ? AND repository = ? AND revoked_at IS NULL AND expires_at > ?`,
  )
    .bind(id, repositoryOf(env).toLowerCase(), now)
    .first<number>("issue");

type Answer = { verdict: GithubVerdict; body: unknown };

type Github = {
  /** 2xx でなければ Unanswered を投げる。ファイルの 404 は null */
  compare: (base: string, head: string) => Promise<Compared>;
  file: (path: string, ref: string) => Promise<string | null>;
  /** 同じ答えのチェックが、この App の名前でもう付いているか */
  has: (answer: Judged) => Promise<boolean>;
  read: () => Promise<Answer>;
  /** 同じリポジトリの親の Issue の番号。無ければ null */
  parent: (issue: number) => Promise<number | null>;
  write: (sha: string, answer: ApprovalAnswer) => Promise<Answer>;
};

async function githubFor(env: Env, pr: number, attempts: number, d: Deps): Promise<Github> {
  const { ask, repo, appId } = await appGithub(env, attempts, d);
  const variables = { owner: repo.owner, name: repo.repo, number: pr };
  return {
    read: () => ask("POST /graphql", { query: APPROVAL_QUERY, variables }),
    has: async ({ sha, reason, policy }) => {
      const found = await ask("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", {
        ref: sha,
        check_name: APPROVAL_CHECK_NAME,
        per_page: 100,
      });
      return alreadyAnswered(bodyOf(found), {
        appId,
        reason,
        policy,
      });
    },
    parent: (issue) => parentOf(ask, repo, issue),
    write: (sha, answer) =>
      ask("POST /repos/{owner}/{repo}/check-runs", approvalCheckRun(sha, answer)),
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

async function parentOf(
  ask: Awaited<ReturnType<typeof appGithub>>["ask"],
  { owner, repo }: { owner: string; repo: string },
  issue: number,
): Promise<number | null> {
  const found = await ask("GET /repos/{owner}/{repo}/issues/{issue_number}/parent", {
    issue_number: issue,
  });
  if (found.status === 404) return null;
  const parent = splitIssueOf(bodyOf(found));
  if (parent === null) throw new Unanswered(RETRY);
  return isElsewhere(parent.repository_url, `${owner}/${repo}`) ? null : parent.number;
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
type Judged = ApprovalAnswer & { sha: string; askFor?: number | null };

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

/** 本文が指す方針が有効で、PR の結ぶ Issue がどれも方針の Issue かその子なら、その ID。結びは本文で選べるので、1 つでも違えば通さない */
async function coveringPolicy(
  github: Github,
  { policyIssue: approved }: Rules,
  claimed: ReturnType<typeof claimedPolicy>,
): Promise<string | undefined> {
  if (claimed === undefined) return undefined;
  const of = await approved(claimed.id);
  if (of === null) return undefined;
  for (const issue of claimed.issues)
    if (issue !== of && (await github.parent(issue)) !== of) return undefined;
  return claimed.id;
}

/** 読めた頭の commit と、確かめ終えられなければ neutral を書いてよいか */
type Seen = { sha: string; writable: boolean };

/**
 * 作り直しに関わる PR を待たせる理由。関わるか、行を読めずに投げるときは、Merge Mode を読めなくても neutral を書かせる
 * （元の PR の commit に付いた success が、作り直した PR にも効くため）
 */
async function remakeReason(
  { remadeFrom }: Rules,
  pull: ApprovalPull,
  seen: Seen,
): Promise<string | undefined> {
  const { writable } = seen;
  seen.writable = true;
  const source = await remadeFrom(remakeQuery(pull));
  if (source !== null)
    return `人の名義の #${source} の作り直しに関わる PR なので、区分によらず待つ`;
  seen.writable = writable;
  return undefined;
}

/** 区分と、複雑度の例外の一覧での答え。Merge Mode を読めなければ null */
async function classAnswer(
  github: Github,
  rules: Rules,
  pull: ApprovalPull,
): Promise<Judged | null> {
  if (rules.mode === undefined) return null;
  const sha = pull.headRefOid;
  const { baseBranch: base } = rules.naming;
  const rule = { mode: rules.mode, base };
  const claimed = claimedPolicy(pull, rule, rules);
  const policy = await coveringPolicy(github, rules, claimed);
  const waiting = waitingReason(pull, rule, policy !== undefined);
  return { sha, reason: waiting ?? (await listReason(github, base, sha)), policy };
}

/** 今の答え。判定しない PR なら null。読めた頭の commit を seen に残す */
async function answerNow(github: Github, rules: Rules, seen: Seen): Promise<Judged | null> {
  const pull = approvalPullOf(bodyOf(await github.read()));
  if (pull === null) throw new Unanswered(RETRY);
  if (!judged(pull)) return null;
  const sha = pull.headRefOid;
  seen.sha = sha;
  // 差分を読めずに投げても前の success を残さないように、行を先に読む
  const remade = await remakeReason(rules, pull, seen);
  // ほかの理由より先に返して、当たったファイルを必ず理由に出す
  const guarded = await guardReason(github, rules, pull);
  if (guarded !== undefined) {
    seen.writable = true;
    return { sha, reason: guarded, askFor: issueOfBranch(pull.headRefName, rules.naming) };
  }
  return remade === undefined ? await classAnswer(github, rules, pull) : { sha, reason: remade };
}

const sameAnswer = (next: Judged | null, { sha, reason, policy }: Judged): boolean =>
  next?.sha === sha && next.reason === reason && next.policy === policy;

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
    bodyOf(await github.write(now.sha, now));
    const next = await answerNow(github, rules, seen);
    if (sameAnswer(next, now)) return now;
    now = next;
  }
  if (now !== null) throw new Unanswered(RETRY);
  return null;
}

/**
 * 確かめ終えずに抜けるときは、前に書いた success を残さないように neutral を書く。Merge Mode を読めないときは、AI の回の PR か
 * 作り直しに関わる PR と分かるか、作り直しの行を読めないときだけ書く（ほかの PR には何も書かない）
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
    const { verdict } = await github.write(seen.sha, { reason: "区分を確かめられなかった" });
    throw verdict.kind === "retry" ? new Unanswered(verdict) : error;
  }
}
