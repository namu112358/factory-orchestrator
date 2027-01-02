import { isShadow, type BeginLabel } from "../director/contract.ts";
import { isSplitRequest } from "../flow/core/split.ts";
import { isApprovalCheckRequest } from "../github/core/approval-check.ts";
import { isApprovalRecallRequest } from "../github/core/approval-recall.ts";
import { isChecksPassedRequest } from "../github/core/checks-passed.ts";
import { isUnblockedRequest } from "../github/core/dependencies-event.ts";
import { isDependentsRequest } from "../github/core/dependents.ts";
import { isEvidenceCheckRequest } from "../github/core/evidence-check.ts";
import { isParentIssueRequest, isParentReopenRequest } from "../github/core/parent-issue.ts";
import { isProtectionsCheckRequest } from "../github/core/protections-check.ts";
import { isPullAssigneeRequest } from "../github/core/pull-assignee.ts";
import { isReviewThreadsRequest } from "../github/core/review-threads-request.ts";
import { isStaleSessionRequest } from "../github/core/stale-session.ts";
import { isWorkingAssigneeRequest } from "../github/core/working-assignee.ts";
import { isProposalCheckRequest } from "../ingest/core/proposal-request.ts";
import { isLabelSetupRequest } from "../repository/core/installation.ts";
import { directorOf } from "../repository/scope.ts";
import { handleApprovalCheck } from "./approval-check.ts";
import { handleApprovalRecall } from "./approval-recall.ts";
import { handleAssign } from "./assign.ts";
import { handleChecksPassed } from "./checks-passed.ts";
import { handleComment } from "./comment.ts";
import { isAssignRequest } from "./core/assign.ts";
import {
  DEFAULT_RETRY_AFTER_SECONDS,
  isCommentRequest,
  isLabelSync,
  isReadyRequest,
  type LabelSync,
  type ReadyRequest,
  writeResult,
} from "./core/dispatch.ts";
import { isThreadPostRequest } from "./core/thread-post.ts";
import { isUpdateBranchRequest } from "./core/update-branch.ts";
import { handleDependents } from "./dependents.ts";
import { defaultDeps, type Deps, type LabelDirector } from "./deps.ts";
import { handleEvidenceCheck } from "./evidence.ts";
import { handleLabelSetup } from "./label-setup.ts";
import { syncLabels } from "./labels.ts";
import { handleAutoIssue, isAutoIssueRequest } from "./main-ci-issue.ts";
import { handleProtectionsCheck, oneCommitCheck } from "./merge-protections.ts";
import { handleParentIssue, handleParentReopen } from "./parent-issue.ts";
import { handleProposalCheck } from "./proposal-check.ts";
import { handlePullAssignee } from "./pull-assignee.ts";
import { handleReady } from "./ready.ts";
import { handleReviewThreads } from "./review-threads.ts";
import { handleSplit } from "./split-issue.ts";
import { handleStaleSession } from "./stale-session.ts";
import { handleThreadPost } from "./thread-post.ts";
import { handleUnblocked } from "./unblocked.ts";
import { handleUpdateBranch } from "./update-branch.ts";
import { handleWorkingAssignee } from "./working-assignee.ts";
import { failedCall, recordWrite, type WriteOutcome } from "./write.ts";

/** ラベルの写しでない件（Ready・コメント・土台の取り込み・土台の CI の Issue・配った後の見張りの Issue・親の Issue・分割・ラベルを作る頼み・担当者・証拠の印・承認の要否・承認の外し直し・マージの決まり・判定の要るスレッド・スレッドの判定・方針の案の写し・前提の外れた・閉じた Issue）を受けたら true */
async function handleOtherKind(
  message: Message<unknown>,
  env: Env,
  director: LabelDirector,
  d: Deps,
): Promise<boolean> {
  const body = message.body;
  if (isReadyRequest(body)) await handleReady(message as Message<ReadyRequest>, env, director, d);
  else if (isCommentRequest(body)) await handleComment(message, body, env, d);
  else if (isUpdateBranchRequest(body)) await handleUpdateBranch(message, body, env, d);
  else if (isLabelSetupRequest(body)) await handleLabelSetup(message, env, d);
  else if (isAssignRequest(body)) await handleAssign(message, body, env, d);
  else return (await handlePullKind(message, env, d)) || handleIssueKind(message, env, director, d);
  return true;
}

/** PR を読んで、印・チェック・担当者・承認の外し直しか、判定の要るスレッドの記録か、スレッドの判定を書く件を受けたら true */
async function handlePullKind(message: Message<unknown>, env: Env, d: Deps): Promise<boolean> {
  const body = message.body;
  if (isEvidenceCheckRequest(body)) await handleEvidenceCheck(message, body, env, d);
  else if (isApprovalCheckRequest(body)) await handleApprovalCheck(message, body, env, d);
  else if (isApprovalRecallRequest(body)) await handleApprovalRecall(message, body, env, d);
  else if (isPullAssigneeRequest(body)) await handlePullAssignee(message, body, env, d);
  else if (isReviewThreadsRequest(body)) await handleReviewThreads(message, body, env, d);
  else if (isThreadPostRequest(body)) await handleThreadPost(message, body, env, d);
  else return handleCommitKind(message, env, d);
  return true;
}

/** 頭の commit に付いたチェックを読んで、合否のチェックを書く件を受けたら true */
async function handleCommitKind(message: Message<unknown>, env: Env, d: Deps): Promise<boolean> {
  const body = message.body;
  if (isProtectionsCheckRequest(body)) await handleProtectionsCheck(message, body, env, d);
  else if (isChecksPassedRequest(body)) await handleChecksPassed(message, body, env, d);
  else return false;
  return true;
}

/** Issue そのものを作る・閉じる・開ける件・止まった会話の印を外す件・担当者が空の Issue に担当者を入れる件・方針の案の写しを合わせる件・前提の外れた・閉じた Issue を見直す件を受けたら true */
async function handleIssueKind(
  message: Message<unknown>,
  env: Env,
  director: LabelDirector,
  d: Deps,
): Promise<boolean> {
  const body = message.body;
  if (isAutoIssueRequest(body)) await handleAutoIssue(message, body, env, d);
  else if (isStaleSessionRequest(body))
    await handleStaleSession(message, body, { env, director, d });
  else if (isWorkingAssigneeRequest(body)) await handleWorkingAssignee(message, body, env, d);
  else if (isSplitRequest(body)) await handleSplit(message, body, env, d);
  else if (isProposalCheckRequest(body)) await handleProposalCheck(message, body, env, d);
  else if (isUnblockedRequest(body)) await handleUnblocked(message, body, env);
  else if (isDependentsRequest(body)) await handleDependents(message, body, env, d);
  else return handleParentKind(message, env, d);
  return true;
}

/** 親の Issue を閉じる・開け直す件を受けたら true */
async function handleParentKind(message: Message<unknown>, env: Env, d: Deps): Promise<boolean> {
  const body = message.body;
  if (isParentIssueRequest(body)) await handleParentIssue(message, body, env, d);
  else if (isParentReopenRequest(body)) await handleParentReopen(message, body, env, d);
  else return false;
  return true;
}

/**
 * GitHub への写しの受け手（GitHub の REST API）。
 * 書く前にオーケストレーターに聞き（beginLabel）、もっと新しい写しがある・もう書いた写しは捨てる。同じ Issue の別の写しを書いている間は後で受け直す。
 * 書き終えたら（書けなくても）オーケストレーターに知らせる（endLabel）。いちばん新しい写しだけを書くので、
 * 5xx で遅れた古い写しが、新しい写しの後に GitHub を上書きすることはない。
 * 影のときは、live の間に積まれて遅れて届いた写しでも GitHub に書かず、捨てたことを記録（ログ）に残して受け取る。
 * 外すときの 404（もう付いていない）は成功に数え、付けるのは付いていても同じ結果なので、同じ写しを 2 回受けても結果は同じ。
 * 上限と 5xx は遅らせて受け直す。ほかの失敗はやり直しても無駄なので、記録して受け取る。
 * あきらめた写しは、オーケストレーターに知らせて `GET /state` に出す（人待ちにはしない。人待ちの写しも、同じ理由で書けないことが多いため）。
 * 書き終えないまま時間が過ぎた写しは、次の見直しで送り直す。
 * 結果は、受け取るたびに D1 の github_writes に残す（後回しにした受け取りは残さない）。
 * 同じキューに積まれる Slack の押しは、dispatch が slack を読めない（モジュールの向き）ので、呼ぶ側が `slackPress` で渡す
 * （受けたら true）。開いている PR の承認の要否の判定し直しと、Issue の見直し（どちらも reconcile）も、同じ理由で `approvalSweep`・`startSweep` で渡す。どれも、ほかの種類より先に見る。
 */
export async function handleGithubSyncBatch(
  batch: MessageBatch<unknown>,
  env: Env,
  deps: Partial<Deps> & Outside & { director?: LabelDirector } = {},
): Promise<void> {
  const d = { ...defaultDeps(), ...deps };
  const director = deps.director ?? directorOf(env);
  for (const message of await oneCommitCheck(batch.messages, env)) {
    if (await takenOutside(message, deps)) continue;
    if (await handleOtherKind(message, env, director, d)) continue;
    await handleLabelSync(message, env, director, d);
  }
}

type Taker = (message: Message<unknown>) => Promise<boolean>;
type Outside = { slackPress?: Taker; approvalSweep?: Taker; startSweep?: Taker };

/** dispatch の読めないモジュールの件を受けたら true */
const takenOutside = async (
  message: Message<unknown>,
  { slackPress, approvalSweep, startSweep }: Outside,
) =>
  (await slackPress?.(message)) === true ||
  (await approvalSweep?.(message)) === true ||
  (await startSweep?.(message)) === true;

async function handleLabelSync(
  message: Message<unknown>,
  env: Env,
  director: LabelDirector,
  d: Deps,
): Promise<void> {
  if (!isLabelSync(message.body)) {
    console.error("ラベルの写しの形が合いません", message.id);
    message.ack();
    return;
  }
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、ラベルの写しを GitHub に書かずに捨てます", message.body);
    message.ack();
    return;
  }
  await syncOne(message as Message<LabelSync>, env, director, d);
}

/** オーケストレーターが書かせなかった写し。busy は後で受け直し、stale（古い・もう書いた）は記録して捨てる */
async function skipSync(
  message: Message<LabelSync>,
  env: Env,
  refusal: Extract<BeginLabel, { go: false }>,
  d: Deps,
): Promise<void> {
  if (refusal.reason === "busy") {
    message.retry({ delaySeconds: refusal.retryAfterSeconds });
    return;
  }
  await recordWrite(env, {
    issue: message.body.issue,
    kind: "label",
    seq: message.body.seq,
    result: "stale",
    httpStatus: null,
    graphql: null,
    attempts: message.attempts,
    at: d.now(),
  });
  message.ack();
}

async function syncOne(
  message: Message<LabelSync>,
  env: Env,
  director: LabelDirector,
  d: Deps,
): Promise<void> {
  const sync = message.body;
  let begin: BeginLabel;
  try {
    begin = await director.beginLabel(sync);
  } catch (error) {
    console.error("オーケストレーターに写してよいかを聞けませんでした", message.id, error);
    message.retry({ delaySeconds: DEFAULT_RETRY_AFTER_SECONDS });
    return;
  }
  if (!begin.go) {
    await skipSync(message, env, begin, d);
    return;
  }
  let outcome: WriteOutcome;
  try {
    outcome = await syncLabels(env, sync, message.attempts, d);
  } catch (error) {
    outcome = failedCall(error, "GitHub に写せませんでした");
  }
  const result = writeResult(outcome.verdict, outcome.detail, message.attempts);
  try {
    await director.endLabel(sync, result === "written", result === "gave-up");
  } catch (error) {
    // 書く手の印は LABEL_LEASE_MS で切れる。書けた印が残らないだけなので、写しは受け取ってよい
    console.error("書き終えたことをオーケストレーターに知らせられませんでした", message.id, error);
  }
  await recordWrite(env, {
    issue: sync.issue,
    kind: "label",
    seq: sync.seq,
    result,
    httpStatus: outcome.httpStatus,
    graphql: null,
    attempts: message.attempts,
    at: d.now(),
  });
  if (result === "retry" && outcome.verdict.kind === "retry") {
    message.retry({ delaySeconds: outcome.verdict.delaySeconds });
  } else {
    if (result === "gave-up") console.error("GitHub への写しをあきらめました", message.id);
    message.ack();
  }
}
