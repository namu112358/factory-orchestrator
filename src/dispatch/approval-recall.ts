/**
 * Approve の後に中身が変わった PR の承認を外し、同じ人にレビューを頼み直す頼みの受け手（積むのは受け口。判定は core/approval-recall.ts）
 */
import { isShadow } from "../director/contract.ts";
import type { ApprovalRecallRequest } from "../github/core/approval-recall.ts";
import { pullShape, read, type Review } from "../github/core/schema.ts";
import { appGithub, RETRY, settleWork, Unanswered } from "./app-github.ts";
import {
  type Approval,
  approvalsOf,
  changedAfterApproval,
  mergedOnlySince,
  recallMessage,
  reviewsOf,
  type Snapshot,
} from "./core/approval-recall.ts";
import { changesOf, type PullCommit, pullCommits } from "./core/evidence.ts";
import type { Deps } from "./deps.ts";

type Answer = Awaited<ReturnType<Awaited<ReturnType<typeof appGithub>>["ask"]>>;

type Ask = (route: string, params?: object) => Promise<Answer>;

/** 影では書かずに捨てる。上限と 5xx は外さずに受け直し、ほかの失敗はあきらめる（どちらも、あきらめたら誤りとしてログに残る） */
export async function handleApprovalRecall(
  message: Message<unknown>,
  { pr }: ApprovalRecallRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、承認を外すかを確かめずに捨てます", pr);
    message.ack();
    return;
  }
  await settleWork(message, "承認の外し直し", async () => {
    const { ask } = await appGithub(env, message.attempts, d, "approval-recall");
    await recall((route, params) => ask(route, { pull_number: pr, ...params }), pr);
  });
}

function bodyOf({ verdict, body }: Answer): unknown {
  if (verdict.kind !== "ok") throw new Unanswered(verdict);
  return body;
}

/** 受け直しても読めない答え（commit が無い・差分が大きすぎるなど）は null */
function readable({ verdict, body }: Answer): unknown {
  if (verdict.kind === "retry") throw new Unanswered(verdict);
  return body;
}

const PULL = "/repos/{owner}/{repo}/pulls/{pull_number}";
const PER_PAGE = 100;

type Target = { base: string; head: string };

type Stale = { approval: Approval; message: string };

/** 開いている PR の土台と頭。閉じていれば null */
async function openTarget(ask: Ask): Promise<Target | null> {
  const pull = read(pullShape, bodyOf(await ask(`GET ${PULL}`)));
  const [base, head] = [pull?.base.ref, pull?.head.sha];
  if (!base || !head) throw new Unanswered(RETRY);
  return pull?.state === "open" ? { base, head } : null;
}

async function recall(ask: Ask, pr: number): Promise<void> {
  const target = await openTarget(ask);
  if (target === null) return;
  const approvals = approvalsOf(await readReviews(ask));
  const older = approvals.filter(({ commit }) => commit !== target.head);
  if (older.length === 0) return;
  const stale = await staleOf(ask, older, target);
  if (stale.length === 0) return;
  // 比べている間に付いた新しい承認は、比べた答えでは外さない
  const now = new Map(approvalsOf(await readReviews(ask)).map((a) => [a.login, a]));
  const current = stale.filter(
    ({ approval }) => now.get(approval.login)?.reviews.at(-1) === approval.reviews.at(-1),
  );
  // 1 つ外せなくても残りは外し、最後に受け直すか、あきらめる
  const failed: Answer[] = [];
  for (const { approval, message } of current)
    failed.push(...(await withdraw(ask, approval, message)));
  console.log("承認を外しました", { pr, people: current.length, failed: failed.length });
  const worst = failed.find(({ verdict }) => verdict.kind === "retry") ?? failed[0];
  if (worst !== undefined) throw new Unanswered(worst.verdict);
}

async function readReviews(ask: Ask): Promise<Review[]> {
  const reviews: Review[] = [];
  for (let page = 1; ; page++) {
    const found = reviewsOf(bodyOf(await ask(`GET ${PULL}/reviews`, { per_page: PER_PAGE, page })));
    if (found === null) throw new Unanswered(RETRY);
    reviews.push(...found);
    if (found.length < PER_PAGE) return reviews;
  }
}

/** GitHub が返す PR の commit は 250 個まで。それより多ければ頭が一覧に無く、取り込みだけとは数えない */
const COMMIT_PAGES = [1, 2, 3];

async function readCommits(ask: Ask): Promise<PullCommit[]> {
  const commits: PullCommit[] = [];
  for (const page of COMMIT_PAGES) {
    const found = pullCommits(
      bodyOf(await ask(`GET ${PULL}/commits`, { per_page: PER_PAGE, page })),
    );
    commits.push(...found);
    if (found.length < PER_PAGE) break;
  }
  return commits;
}

async function staleOf(ask: Ask, older: readonly Approval[], target: Target): Promise<Stale[]> {
  const commits = await readCommits(ask);
  const atHead = await snapshot(ask, target.base, target.head);
  const stale: Stale[] = [];
  for (const approval of older) {
    const { commit } = approval;
    const files =
      commit === null
        ? null
        : changedAfterApproval(
            await snapshot(ask, target.base, commit),
            atHead,
            mergedOnlySince(commit, target.head, commits),
          );
    if (files?.length !== 0) stale.push({ approval, message: recallMessage(commit, files) });
  }
  return stale;
}

async function snapshot(ask: Ask, base: string, commit: string): Promise<Snapshot> {
  const compared = await ask("GET /repos/{owner}/{repo}/compare/{basehead}", {
    basehead: `${base}...${commit}`,
  });
  const tree = await ask("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", {
    tree_sha: commit,
    recursive: "1",
  });
  return { changes: changesOf(readable(compared)), tree: readable(tree) };
}

/**
 * 先に頼み直す。先に外すと、頼み直しだけが失敗して受け直したときに、外した承認がもう見つからず、だれにも頼まずに終わる。
 * 頼めない人（書き込みの権限を失ったなど）でも、承認は外す。外せなかった答えを返す
 */
async function withdraw(
  ask: Ask,
  { login, reviews }: Approval,
  message: string,
): Promise<Answer[]> {
  const asked = await ask(`POST ${PULL}/requested_reviewers`, { reviewers: [login] });
  if (asked.verdict.kind === "retry") return [asked];
  if (asked.verdict.kind === "fatal")
    console.error("承認を外した人に、レビューを頼み直せません", asked.status);
  const failed: Answer[] = [];
  for (const review of reviews) {
    const answer = await ask(`PUT ${PULL}/reviews/{review_id}/dismissals`, {
      review_id: review,
      message,
      event: "DISMISS",
    });
    if (answer.verdict.kind !== "ok") failed.push(answer);
  }
  return failed;
}
