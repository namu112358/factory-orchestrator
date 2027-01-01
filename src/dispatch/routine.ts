import { isPaused, isShadow } from "../director/contract.ts";
import { withInstructions } from "../flow/core/assess-guide.ts";
import { waitingKinds } from "../flow/core/change-class.ts";
import { FLOW } from "../flow/core/flow.ts";
import { leftoversNote } from "../flow/core/leftovers.ts";
import { pairable } from "../flow/core/pair-mode.ts";
import { parseSplitPlan, type SplitPlan } from "../flow/core/split.ts";
import type { Job } from "../flow/core/types.ts";
import { ASSESS_GUIDE, JOB_GUIDES } from "../flow/guides.ts";
import { UNCOUNTED_STATUSES } from "../github/core/commit-status.ts";
import { uncountedForFix } from "../github/core/draft-check.ts";
import type { RejectReason } from "../ingest/core/rejection.ts";
import { checkKey, credential } from "../ingest/ingest.ts";
import { reject, rejectJson } from "../ingest/rejection.ts";
import { claimBranch, claimTools, type Naming, safeBranch } from "../repository/core/naming.ts";
import { labelInstructionsOf } from "../repository/label-instructions.ts";
import { namingOf } from "../repository/naming.ts";
import { readPairMode } from "../repository/pair-mode.ts";
import { chosenApprovalMode, chosenMergeMode } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import { sha256, type ClaimResult } from "./claim-store.ts";
import type { CommentRequest } from "./core/dispatch.ts";
import {
  headFitsIssue,
  type PlacedArtifacts,
  prCreator,
  tooLongArtifact,
} from "./core/open-pull.ts";
import { type OwnerAnswer, parseOwnerInput } from "./core/owner.ts";
import { type ClaimInput, type DoneInput, parseClaimInput, parseDoneInput } from "./core/run.ts";
import type { Below } from "./core/stack-target.ts";
import { defaultDeps, type Deps } from "./deps.ts";
import { openPull, type OpenedPull, type OpenPullEnv } from "./open-pull.ts";
import { protectedInBranch } from "./protected-paths.ts";
import { recordAssignment } from "./pull-people.ts";
import { answerProblem } from "./research-answer.ts";
import { withSecondOpinion } from "./second-opinion.ts";
import { proposeSplit } from "./split-propose.ts";
import { askCatchUp, linkResult, stackTargetOf } from "./stack-target.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status });

const CLAIM_KEY_HEADER = "x-factory-claim-key";
export const CLAIM_TOKEN_HEADER = "x-factory-claim-token";
const DONE_TOKEN_HEADER = "x-factory-done-token";

// 見立てを求める前の手順書で動いている回も、答えを読んで足せるようにする
const BAD_DONE =
  "本文の形が合いません（refined・refined-interactive には risk・effort・priority のラベルの名前が要ります。priority は p1〜p3）";

const BAD_BODY = Symbol("bad-body");
export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return BAD_BODY;
  }
}

export const badInput = (raw: unknown, error = "本文の形が合いません") =>
  rejectJson(error, 400, raw === BAD_BODY ? "bad-body" : "bad-shape");

/** 起動の札で名乗った /claim を断る理由（断らなければ null） */
function claimRefusal(byToken: boolean, result: ClaimResult): RejectReason | null {
  if ("denied" in result) return result.denied === "unauthorized" ? "bad-key" : result.denied;
  // 札を見ない前の版のオーケストレーター（配った直後）が取らせた答えは受けない（札が確かめられていない）
  return byToken && result.claimed && result.auth !== "token" ? "bad-key" : null;
}

/** 止めている間は札を使わせない（止め札を外した後に、同じ札で取り直せる） */
async function claimUnlessPaused(
  env: Env,
  input: NonNullable<ReturnType<typeof parseClaimInput>>,
  claimToken: string | null,
): Promise<ClaimResult> {
  const claim = claimToken ? { ...input, launch: await sha256(claimToken) } : input;
  if (!isPaused(env.DIRECTOR_MODE)) return directorOf(env).claim(claim);
  try {
    await directorOf(env).notePausedClaim(claim);
  } catch (error) {
    console.error("止めている間の `/claim` を記録できませんでした", error);
  }
  return { claimed: false };
}

/**
 * POST /claim: 起動の文の札（claim_token）を `X-Factory-Claim-Token` で受ける。札が無ければ、共有の合言葉（ROUTINE_CLAIM_KEY）を
 * `X-Factory-Claim-Key` で受ける（無ければ `Authorization: Bearer`。移す間だけ）。
 * 本文は `{ "issue": 7, "run": 2, "session_id": "<任意>", "paste": <任意> }`。session_id は routine_claims に残し、
 * OpenTelemetry の記録（otel_events.session_id）を Issue と回に結ぶのに使う。paste（貼った指示文の版）も残し、管理画面で古い指示文を見分ける。
 * 取れなくても 200（「何もせずに終える」を返す）。
 * 取れたら、手順の文（`guides`。docs/jobs/ のファイル名 → 中身）も返す。Routine は、リポジトリの docs/jobs/ ではなく、これを読む。
 * 仕事の手順は互いを参照するので、仕事ごとに絞らず全部を返す（Routine は答えをファイルに置き、要る手順だけを取り出して読む）。
 * auto_scope: 自動で進める危険度・手間の上限。整えの回が人に渡す線と、実装の回が、見立てより重いと分かったときに止まる線にする（docs/jobs/refine.md・implement.md）。
 * merge_mode: 慎重型（hitl）か自律型（hotl）か。迷ったときに、人に聞くか AI が決めるかを分ける（docs/jobs/doubt.md）。
 * approval_kinds: 今の設定で持ち主の Approve を待つ区分。merge_mode では「レビューする対象」の段を見分けられないので、問いと解説を付けるかはこれで決める（docs/jobs/approve.md）。
 * explainer: `/done` の pull_request で explainer（図解の解説）を受けられる印。知らない版は、知らない項目の付いた `/done` を断るので、手順書はこれを見てから送る。
 * accepts_remaining: `/done` の remaining を受けられる印。残りの中身は、別の名前（remaining）で渡せるように空けてある。
 * pair: 2 体で実装してよいか。設定と仕事だけで決め、Issue のラベル（pair:*）は手順書が読む（docs/design/routines.md の「2 体で実装する設定」）。
 * pr_creator: app なら、Routine は PR を作らず、`/done` の pull_request で渡す（オーケストレーターの App が作る。src/dispatch/core/open-pull.ts）。
 */
export async function handleClaim(request: Request, env: Env): Promise<Response> {
  const claimToken = request.headers.get(CLAIM_TOKEN_HEADER);
  if (!claimToken) {
    const keyFailure = await checkKey(env.ROUTINE_CLAIM_KEY, credential(request, CLAIM_KEY_HEADER));
    if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  }
  const raw = await readJson(request);
  const input = parseClaimInput(raw);
  if (!input) return badInput(raw);
  const result = await claimUnlessPaused(env, input, claimToken);
  const refusal = claimRefusal(Boolean(claimToken), result);
  if (refusal) return rejectJson("認められません", 401, refusal);
  // 共有の合言葉を受けなくする前に、もう使われていないことを確かめる（取れた回は GET /state の claimAuth にもある）
  console.log("`/claim` を受けた鍵", {
    issue: input.issue,
    run: input.run,
    auth: claimToken ? "token" : "key",
  });
  return json(
    result.claimed
      ? {
          ...workOf(input, result, request.url, env),
          pair: pairable(result.job) && (await readPairMode(env)),
          guides: await guidesOf(env),
        }
      : { claimed: false, action: "exit" },
  );
}

/** 取れた回を落とさないよう、追加の指示を読めなければ、共通の基準で進める */
async function guidesOf(env: Env): Promise<Record<string, string>> {
  try {
    const instructions = await labelInstructionsOf(env);
    return { ...JOB_GUIDES, "assess.md": withInstructions(ASSESS_GUIDE, instructions) };
  } catch (error) {
    console.error("ラベル付けの追加の指示を読めませんでした", error);
    return { ...JOB_GUIDES };
  }
}

/** pull: 会話で進めた PR の直しなら、その PR の番号（docs/jobs/fix.md の「会話で進めた PR の衝突を解く」） */
function branchOf(
  issue: number,
  { attendedRef, pullRef, owner }: Extract<ClaimResult, { claimed: true }>,
  naming: Naming,
): { branch: string; pull?: number } {
  const attended = attendedRef ?? null;
  return safeBranch(attended)
    ? { branch: attended, pull: issue }
    : { branch: claimBranch(issue, naming, { pullRef, login: owner }) };
}

/** 今の PR を続ける仕事 */
const CONTINUES_PULL: ReadonlySet<Job> = new Set<Job>(["fix", "rereview", "reassess"]);

/**
 * 直しの回には、積んだ PR に下の層を飛ばして既定のブランチを取り込まないよう、今の PR の向き先を渡す。積む実装の回には、下の層のブランチを渡す
 */
function baseOf(
  { job, pullBase, stackBase }: Extract<ClaimResult, { claimed: true }>,
  naming: Naming,
): string {
  const base = (CONTINUES_PULL.has(job) ? pullBase : stackBase) ?? null;
  return safeBranch(base) ? base : naming.baseBranch;
}

/** 取れた回に返す、仕事の中身 */
function workOf(
  input: ClaimInput,
  result: Extract<ClaimResult, { claimed: true }>,
  url: string,
  env: Env,
): Record<string, unknown> {
  const naming = namingOf(env);
  return {
    claimed: true,
    action: "work",
    issue: input.issue,
    run: input.run,
    job: result.job,
    ...branchOf(input.issue, result, naming),
    base: baseOf(result, naming),
    token: result.token,
    // 呼ばれた `/claim` の隣（リポジトリの頭 `/r/<owner>/<name>` を保つ）
    done_url: new URL("done", url).href,
    pr_creator: prCreator(env as Env & OpenPullEnv),
    explainer: true,
    accepts_remaining: true,
    // draft でも直さないチェックは、Ready の判定と同じ一覧から渡す（docs/jobs/fix.md）
    tools: {
      ...claimTools(naming),
      uncounted: uncountedForFix(naming, (env as OpenPullEnv).GITHUB_APP_ID),
      uncounted_statuses: UNCOUNTED_STATUSES,
    },
    auto_scope: FLOW.scope[result.autoLine ?? "auto"],
    merge_mode: chosenMergeMode(env) ?? "hitl",
    approval_kinds: waitingKinds(chosenApprovalMode(env) ?? "behavior"),
  };
}

/** 受けられない `/done` の答え（finish と checkDone で同じ） */
function refused(reason: "unauthorized" | "stale" | "conflict" | "mismatch"): Response {
  if (reason === "unauthorized") return rejectJson("認められません", 401, "bad-key");
  if (reason === "stale") return rejectJson("回が古いので受けません", 409, "stale");
  if (reason === "mismatch") {
    // Routine が見分けて failed で呼び直せるよう、理由を本文に入れる
    const body = { error: "終わり方が、この回の仕事に合いません", reason: "mismatch" };
    return reject(Response.json(body, { status: 409 }), "mismatch");
  }
  return rejectJson("前に違う終わり方を受けています", 409, "conflict");
}

/** 作った PR について、`/done` の答えに足す項目（evidence・explainer は、渡されたときだけ） */
type OpenedAnswer = { pull_request: number } & PlacedArtifacts;

/** stackLinked: 積む相手の PR とスタックにつなげたか（終わりと一緒に台帳に残す。つなぐ相手でなければ無い） */
type Opened = { answer: OpenedAnswer; stackLinked?: boolean };

/** PR を作る前に断る答え。作ってよければ null */
function pullUnfit(
  input: DoneInput & { pullRequest: NonNullable<DoneInput["pullRequest"]> },
  env: Env,
  naming: ReturnType<typeof namingOf>,
): Response | null {
  if (isPaused(env.DIRECTOR_MODE)) {
    return json({ error: "止めている間なので、PR を作りません", reason: "not-live" }, 503);
  }
  if (!headFitsIssue(input.pullRequest.head, input.issue, naming)) {
    return rejectJson("ブランチが、この Issue のものではありません", 400, "bad-head");
  }
  // 受けてからでは縮めて送り直せないので、PR を作る前に断る
  const tooLong = tooLongArtifact(input.pullRequest);
  if (tooLong !== null) {
    const error = `${tooLong} が長すぎます。縮めて呼び直してください`;
    return json({ error, reason: `${tooLong}-too-long` }, 400);
  }
  return null;
}

/**
 * pull_request の付いた `/done` で、オーケストレーターの App が PR を作る。合言葉と回を先に確かめ（受けられない `/done` で PR を作らない）、
 * ブランチがその Issue のものかを確かめる。作れなければ 502（Routine は呼び直すか、failed で終える）。作れたら PR の番号と、証拠と解説を置いた結果。
 * 積む相手のある回では、下の層へ向けて作ってスタックにつなぐ。下の層がもうマージされていれば、既定のブランチへ向け、取り込みを 1 回頼む（core/stack-target.ts）。
 * AI の回に変えさせないファイルをブランチが変えていれば、作らずに 400（終わりも受けないので、戻して push し、呼び直せる）。
 * 前に受けた終わりの呼び直しなら作らずに null（その間に PR が閉じていても、finish の duplicate と同じに通す）。
 * 止め札（paused）では作らずに 503（終わりも受けない。受けると、PR の無いまま pr-created に進むため）。shadow では作る
 * （アカウントを移す・ラベルの名前を替える手順は、影の間も動いているセッションが最後まで PR を作れる前提）
 */
async function openPullForDone(
  input: DoneInput & { pullRequest: NonNullable<DoneInput["pullRequest"]> },
  token: string,
  env: Env,
  deps: Deps,
): Promise<Opened | Response | null> {
  const unfit = pullUnfit(input, env, namingOf(env));
  if (unfit) return unfit;
  const director = directorOf(env);
  const { pullRequest: _, ...done } = input;
  const checked = await director.checkDone({ ...done, token });
  if (!checked.ok) return refused(checked.reason);
  return checked.repeated ? null : openUnlessProtected(input, checked, env, deps);
}

async function openUnlessProtected(
  { issue, pullRequest }: DoneInput & { pullRequest: NonNullable<DoneInput["pullRequest"]> },
  { owner, below = null }: { owner: string | null; below?: Below | null },
  env: Env,
  deps: Deps,
): Promise<Opened | Response> {
  const target = await stackTargetOf(env, deps, below);
  if (target === null) return pullFailed(issue, "下の層の PR を読めません");
  const { head } = pullRequest;
  const files = await protectedInBranch(env, deps, { bases: target.compareWith, head });
  if (files.length > 0) return protectedRefusal(files);
  // 影では PR は作るが（openPullForDone の説明）、担当者は、ほかの書き込みと同じく足さない
  const shadow = isShadow(env.DIRECTOR_MODE);
  const assignee = shadow ? null : owner;
  const opened = await openPull(env as Env & OpenPullEnv, deps, pullRequest, {
    base: target.base,
    assignee,
    // 呼び直しまでに下の層がマージされて向き先が替わっても、2 つめの PR を作らない
    reuse: below !== null,
    stackOn: shadow ? null : target.stackOn,
  });
  if (!opened.ok) return pullFailed(issue, opened.reason);
  if (target.catchUp) await askCatchUp(env, { issue, pr: opened.number, sha: opened.sha });
  const answer = await recordOpened(opened, { issue, assignee }, env, deps);
  const stackLinked = shadow ? undefined : linkResult(target, opened);
  return { answer, ...(stackLinked === undefined ? {} : { stackLinked }) };
}

/** 409 にしない（AI の回は、409 を「古い回なので何もせずに終える」と読む） */
const protectedRefusal = (files: readonly string[]): Response =>
  json(
    {
      error: "AI の回に変えさせないファイルを変えています。戻して push し、呼び直してください",
      reason: "protected-paths",
      files,
    },
    400,
  );

function pullFailed(issue: number, reason: string): Response {
  console.error("AI の PR を作れませんでした", { issue, reason });
  // 回の画面を見る人が、Worker のログを開かずに理由を読めるように、答えにも入れる
  return json({ error: "PR を作れませんでした", reason: "pr-create-failed", detail: reason }, 502);
}

async function recordOpened(
  { number: pr, assignment, placed }: OpenedPull,
  { issue, assignee }: { issue: number; assignee: string | null },
  env: Env,
  deps: Deps,
): Promise<OpenedAnswer> {
  if (assignee !== null && assignment !== undefined) {
    await recordAssignment(env, deps, { issue, pr, assignee }, assignment);
  }
  return { pull_request: pr, ...placed };
}

/**
 * split の付いた `/done` で、分割の案を残してコメントに書く（承認を待たない案なら、分ける頼みも積む）。合言葉と回と仕事を先に確かめる。書いたコメントの番号を返す
 * （前に受けた終わりの呼び直し・影なら null）
 */
function splitForDone(
  input: DoneInput,
  token: string,
  env: Env,
  deps: Deps,
): Response | Promise<number | Response | null> {
  const parsed = parseSplitPlan(input.split);
  if (!parsed.ok)
    return rejectJson(`split の形が合いません: ${parsed.errors.join(" / ")}`, 400, "bad-shape");
  if (isPaused(env.DIRECTOR_MODE))
    return json({ error: "止めている間なので、分割の案を受けません", reason: "not-live" }, 503);
  return recordSplit({ ...input, token }, parsed.plan, env, deps);
}

async function recordSplit(
  { issue, run, outcome, token, asked = false }: DoneInput & { token: string },
  plan: SplitPlan,
  env: Env,
  deps: Deps,
): Promise<number | Response | null> {
  const checked = await directorOf(env).checkDone({ issue, run, outcome, token });
  if (!checked.ok) return refused(checked.reason);
  if (checked.job !== "refine") return refused("mismatch");
  return checked.repeated ? null : proposeSplit({ issue, run, plan, asked }, env, deps);
}

/**
 * 調査の答えのコメントが Issue に無い・確かめられない `researched` を断る答え（受けてよければ null）。受けると、答えが無いのに
 * 「答えが出た」と人に知らせるため。終わりは受けないので、書いてから呼び直せる。409 にしない理由は protectedRefusal と同じ
 */
async function unanswered(
  { issue, run, outcome }: DoneInput,
  token: string,
  env: Env,
  deps: Deps,
): Promise<Response | null> {
  if (outcome !== "researched") return null;
  const checked = await directorOf(env).checkDone({ issue, run, outcome, token });
  if (!checked.ok) return refused(checked.reason);
  const reason = checked.repeated ? null : await answerProblem(env, deps, { issue, run });
  if (reason === null) return null;
  return reason === "answer-missing"
    ? json({ error: "この回の答えのコメントが、Issue にありません", reason }, 400)
    : json({ error: "答えのコメントを確かめられませんでした", reason }, 502);
}

/**
 * POST /done: 合言葉（`/claim` が返した token）は `X-Factory-Done-Token` で受ける（無ければ `Authorization: Bearer`）。
 * 任意の `prereview`（push の前のレビューの結果）は、形の合う項目だけを D1 に残し、合わない値は捨てて `/done` そのものは受ける。
 * 任意の `comment_id`（問いを書いたコメントの番号）は、オーケストレーターが答え待ちの入りに持ち、人の番の DM に文を出すのに使う（形が合わなければ捨てる）。
 * `risk`・`effort`・`priority`（リファインメントの見立て）は、`refined`・`refined-interactive` では 3 つとも要り、無い・一覧に無い値なら
 * 400（回は終わらないので、足して呼び直せる）。確定した後に届いた見立ては、受けて捨てる。ほかの終わり方では読まない。
 * 任意の `pull_request`（`{ head, title, body, evidence?, explainer? }`。pr-created だけ）があれば、受ける前にオーケストレーターの App が PR を作る（openPullForDone）。
 * `researched` は、その回の答えのコメントが Issue にあるときだけ受ける（unanswered）。
 * 任意の `split`（リファインメントの blocked だけ）は、大きい Issue を分ける案（splitForDone）。
 * 任意の `leftovers`（範囲の外にした仕事のうち、扱う Issue の無いもの）は、終わりを受けた後に Issue のコメントで人に知らせる（announceLeftovers）。
 * 任意の `remaining`（`{ criteria, next, files, human }`。pr-created・fixed だけ）は、分けた PR の残りとして台帳に置く。形が合わなければ、残りは無いものにする。
 * 同じ `/done` を 2 回受けても、答えは同じ。
 */
export async function handleDone(
  request: Request,
  env: Env,
  deps: Deps = defaultDeps(),
): Promise<Response> {
  const token = credential(request, DONE_TOKEN_HEADER);
  if (!token) return rejectJson("認められません", 401, "no-key");
  const raw = await readJson(request);
  const parsed = parseDoneInput(raw);
  if (!parsed) return badInput(raw, BAD_DONE);
  const { pullRequest, split, asked: _, leftovers, ...input } = parsed;
  const opened =
    pullRequest === undefined
      ? await unanswered(parsed, token, env, deps)
      : await openPullForDone({ ...input, pullRequest }, token, env, deps);
  if (opened instanceof Response) return opened;
  const proposed = split === undefined ? null : await splitForDone(parsed, token, env, deps);
  return proposed instanceof Response
    ? proposed
    : finishDone(input, { token, opened, commentId: proposed, leftovers }, env, deps);
}

/**
 * 範囲の外にした仕事を知らせるコメントを、GitHub への写しのキューに積む。本文に書くだけでは、だれにも知らせが行かない。
 * 積めなくても終わりは受けたままにし、答えで伝える（同じ `/done` を呼び直せば積み直す。受け手が 2 つめを書かない）
 */
async function announceLeftovers(
  { issue, run }: Pick<DoneInput, "issue" | "run">,
  items: readonly string[],
  env: Env,
): Promise<"queued" | "failed"> {
  const body: CommentRequest = {
    kind: "comment",
    note: "leftovers",
    issue,
    run,
    body: leftoversNote(run, items),
  };
  try {
    await env.GITHUB_SYNC_QUEUE.sendBatch([{ body }]);
    return "queued";
  } catch (error) {
    console.error("範囲の外にした仕事の知らせを積めませんでした", issue, error);
    return "failed";
  }
}

/**
 * リファインメントの見立てに、2 つめの見立てを合わせたもの（聞かなければ空）。終わりを受ける（見立てを確定し、next:implement を付ける）前に決める。
 * 受けない終わり・もう受けた終わり・もう確定した Issue では、Claude API を呼ばない
 */
async function reviewed(
  { issue, run, outcome, assessment }: DoneInput,
  token: string,
  env: Env,
  deps: Deps,
): Promise<Pick<DoneInput, "assessment">> {
  if (assessment === undefined) return {};
  const checked = await directorOf(env).checkDone({ issue, run, outcome, token });
  if (!checked.ok || checked.repeated || checked.assessed) return {};
  return { assessment: await withSecondOpinion(env, deps, { issue, run }, assessment) };
}

/** opened・commentId: 終わりを受ける前に作った PR と、書いた分割の案のコメント */
async function finishDone(
  input: Omit<DoneInput, "pullRequest" | "split" | "leftovers">,
  given: {
    token: string;
    opened: Opened | null;
    commentId: number | null;
    leftovers: string[] | undefined;
  },
  env: Env,
  deps: Deps,
): Promise<Response> {
  const { token, opened, commentId, leftovers } = given;
  const settled = await reviewed(input, token, env, deps);
  const result = await directorOf(env).finish({
    ...input,
    ...settled,
    ...(commentId === null ? {} : { commentId }),
    ...(opened?.stackLinked === undefined ? {} : { stackLinked: opened.stackLinked }),
    token,
  });
  if (!result.ok) return refused(result.reason);
  return json({
    done: true,
    issue: input.issue,
    run: input.run,
    outcome: result.outcome,
    ...opened?.answer,
    ...(leftovers ? { leftovers: await announceLeftovers(input, leftovers, env) } : {}),
  });
}

/** 札が合わなければ null。止め札では、札を確かめてから stale と答える */
async function ownerAnswer(
  env: Env,
  sessionIds: readonly string[],
  run: { issue: number; run: number; token: string } | null,
): Promise<OwnerAnswer | null> {
  const paused = isPaused(env.DIRECTOR_MODE);
  const director = directorOf(env);
  if (!run) return paused ? "stale" : director.owner(sessionIds);
  const owner = await director.owner({ ...run, given: await sha256(run.token) });
  return owner !== null && paused ? "stale" : owner;
}

/**
 * POST /owner: セッションが、回の持ち主として、まだ外へ送ってよいかを答える（`.claude/hooks/owner-guard.mjs` が聞く）。
 * `/claim` が返した回ごとの札（`X-Factory-Done-Token`）と本文の issue・run で聞けば、その回が今の回かを答える（札が合わなければ 401）。
 * 札が無ければ、共有の合言葉（`/claim` と同じ）で、`/claim` で名乗った session_id で引く（移す間だけ）。
 * 読むだけで、番は動かさない。答えはいずれも 200。
 * 止め札（paused）では、どのセッションにも stale と答え、フックに push と PR の操作を断らせる。
 */
export async function handleOwner(request: Request, env: Env): Promise<Response> {
  const runToken = request.headers.get(DONE_TOKEN_HEADER);
  const raw = await readJson(request);
  const input = parseOwnerInput(raw);
  const run =
    runToken && input?.run ? { issue: input.run.issue, run: input.run.run, token: runToken } : null;
  if (!run) {
    const keyFailure = await checkKey(env.ROUTINE_CLAIM_KEY, credential(request, CLAIM_KEY_HEADER));
    if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  }
  if (!input) return badInput(raw);
  const owner = await ownerAnswer(env, input.sessionIds, run);
  return owner === null ? rejectJson("認められません", 401, "bad-key") : json({ owner });
}
