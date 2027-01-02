import { keepGithubEvent } from "../d1/core/d1-writes.ts";
import { withRunColumn } from "../d1/run-column.ts";
import { type RecordStatement } from "../director/contract.ts";
import { limitMs } from "../flow/core/limits.ts";
import { type People, peopleOf } from "../flow/core/person.ts";
import { approvalCheckRequestOf } from "../github/core/approval-check.ts";
import {
  APPROVAL_RECALL_DELAY_SECONDS,
  approvalRecallRequestOf,
} from "../github/core/approval-recall.ts";
import { UNBLOCKED_DELAY_SECONDS, unblockedRequestOf } from "../github/core/dependencies-event.ts";
import { dependentsRequestOf } from "../github/core/dependents.ts";
import {
  EVIDENCE_CHECK_DELAY_SECONDS,
  evidenceCheckRequestOf,
} from "../github/core/evidence-check.ts";
import {
  baseAdvanced,
  githubEventTime,
  githubRecord,
  ignoredReason,
  type IssueTurnEvent,
  payloadRepository,
  type PermissionCheck,
  writerToAsk,
  taskLabels,
  toTurnEvent,
} from "../github/core/github.ts";
import { issueLabelRequestOf } from "../github/core/issue-label-request.ts";
import { parentIssueRequestOf, parentReopenRequestOf } from "../github/core/parent-issue.ts";
import { protectionsCheckRequestOf } from "../github/core/protections-check.ts";
import {
  PULL_ASSIGNEE_DELAY_SECONDS,
  pullAssigneeRequestOf,
} from "../github/core/pull-assignee.ts";
import { pullRiskRequestOf } from "../github/core/pull-risk-request.ts";
import { type PrFact, prFact } from "../github/core/pulls.ts";
import {
  REVIEW_THREADS_DELAY_SECONDS,
  reviewThreadsRequestOf,
} from "../github/core/review-threads-request.ts";
import { splitRequestOf } from "../github/core/split-approval.ts";
import { workingAssigneeRequestOf } from "../github/core/working-assignee.ts";
import { fetchWriter } from "../github/writer.ts";
import { judgesReviewThreads } from "../repository/core/feature-settings.ts";
import { isInstallationEvent } from "../repository/core/installation.ts";
import { namingOf } from "../repository/naming.ts";
import { repositoryOf, usesTrunkMergeProtection } from "../repository/repository.ts";
import { directorOf, lookupScope } from "../repository/scope.ts";
import { askChecksPassed } from "./checks-passed.ts";
import { writesCheckDirectly } from "./core/checks.ts";
import { keyReason, type RejectReason } from "./core/rejection.ts";
import { parseSignal, signalToTurnEvent, type Signal } from "./core/signal.ts";
import { signalDraftCheck, signalDraftStatus } from "./draft-check.ts";
import { type EventReading, eventRecords, type OpenedEvent, saveRecords } from "./event-records.ts";
import { keepFindings } from "./findings.ts";
import { rejectForeign } from "./foreign.ts";
import { handOver, type Handover, type InboxInput } from "./forward.ts";
import { handleInstallation } from "./installation.ts";
import { keepLocalCi } from "./local-ci.ts";
import { keepOutcomes } from "./outcomes.ts";
import { keepProposal } from "./proposals.ts";
import { rejectJson } from "./rejection.ts";

/** フックの知らせの鍵を受けるヘッダ（無ければ `Authorization: Bearer` を見る） */
const SIGNAL_KEY_HEADER = "x-factory-signal-key";

const encoder = new TextEncoder();
const SIGNATURE = /^sha256=([0-9a-f]{64})$/u;

/** GitHub の署名（`sha256=` と HMAC-SHA256 の 16 進）を、時間の差が出ない比べ方で確かめる */
async function verifyGithubSignature(
  secret: string | undefined,
  body: ArrayBuffer,
  header: string | null,
): Promise<boolean> {
  const match = SIGNATURE.exec(header ?? "");
  if (!secret || !match) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = await crypto.subtle.sign("HMAC", key, body);
  return crypto.subtle.timingSafeEqual(expected, Uint8Array.fromHex(match[1]));
}

/** 鍵を比べる。長さで差が出ないよう、両方の SHA-256 を時間の差が出ない比べ方で比べる */
async function sameKey(expected: string | undefined, given: string | null): Promise<boolean> {
  if (!expected || given === null) return false;
  const [a, b] = await Promise.all(
    [expected, given].map((v) => crypto.subtle.digest("SHA-256", encoder.encode(v))),
  );
  return crypto.subtle.timingSafeEqual(a, b);
}

/**
 * 断るなら理由を返す。合っていれば null。比べ方は sameKey と同じ（時間の差が出ない）。
 */
export async function checkKey(
  expected: string | undefined,
  given: string | null,
): Promise<RejectReason | null> {
  return keyReason(expected, given, await sameKey(expected, given));
}

/**
 * 鍵・合言葉を読む。口ごとのヘッダ（name）があれば、それだけを見る。無いときだけ `Authorization: Bearer` を見る。
 * クラウドの環境では、プロキシが同じホストへの `Authorization` に別の口の鍵（OTLP の鍵）を差し込むので、
 * Routine のセッションは口ごとのヘッダで送る（`docs/routine/prompt.md`）。
 */
export function credential(request: Request, name: string): string | null {
  const own = request.headers.get(name);
  if (own !== null) return own;
  const auth = request.headers.get("authorization");
  return auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const unauthorized = (reason: RejectReason) => rejectJson("認められません", 401, reason);
const badRequest = (error: string, reason: RejectReason) => rejectJson(error, 400, reason);

/** 本文を JSON として読む。GitHub の form 形式（payload=...）も受ける。読めなければ undefined */
function parsePayload(raw: ArrayBuffer, contentType: string | null): unknown {
  try {
    const text = new TextDecoder().decode(raw);
    if (contentType?.startsWith("application/x-www-form-urlencoded")) {
      const payload = new URLSearchParams(text).get("payload");
      return payload === null ? undefined : JSON.parse(payload);
    }
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * 出来事のリポジトリの環境変数（src/repository/scope.ts）。対象でないリポジトリの出来事は、受け取って何もしない
 * （GitHub の側の配送を失敗にしない。App を入れただけで台帳に無いリポジトリからも届く）。
 * 本文にリポジトリが無い出来事は、今までどおり環境変数のリポジトリのものとして受ける
 */
async function scopeOfEvent(env: Env, delivery: string, payload: unknown): Promise<Env | Response> {
  const repository = payloadRepository(payload);
  if (repository === null) return env;
  const found = await lookupScope(env, repository);
  if (found.env !== null) return found.env;
  // リポジトリの名前を置かず、台帳も空の配り（手元の試し）は、届いた出来事をどれも自分のものとして受けてきた。
  // 台帳に行がある・台帳を読めないときは、行の無いリポジトリの出来事を、名前の無いオーケストレーターに入れない
  if (env.GITHUB_REPOSITORY.trim() === "" && found.empty && !found.unavailable) return env;
  if (found.unavailable) {
    // 台帳を読めないと、見ているリポジトリかを決められない。毎時の突き合わせが拾う
    console.error("台帳を読めないので、出来事を受けられません", delivery, repository);
    return json({ error: "リポジトリの台帳を読めませんでした" }, 503);
  }
  console.warn("対象でないリポジトリの出来事です", delivery, repository);
  return json({ stored: false, unwatched: true });
}

/** 出来事を処理する環境変数。ここで終わる出来事（インストール・受けない出来事）は、その答え */
async function admit(
  env: Env,
  got: { delivery: string; event: string; payload: unknown },
  fetcher: typeof fetch,
): Promise<Env | Response> {
  if (isInstallationEvent(got.event)) return handleInstallation(env, got, fetcher);
  // 台帳より先に確かめる（よそのアカウントの行があっても・台帳が空の配りでも受けない）
  const rejected = await rejectForeign(env, got, fetcher);
  return rejected ?? scopeOfEvent(env, got.delivery, got.payload);
}

/** 署名・ヘッダ・本文を確かめ、出来事のリポジトリの環境変数を決める。受けないときは、その答え */
async function openEvent(
  request: Request,
  env: Env,
  fetcher: typeof fetch,
): Promise<OpenedEvent | Response> {
  const raw = await request.arrayBuffer();
  const signature = request.headers.get("x-hub-signature-256");
  if (!(await verifyGithubSignature(env.GITHUB_WEBHOOK_SECRET, raw, signature))) {
    if (!env.GITHUB_WEBHOOK_SECRET) return unauthorized("not-configured");
    return unauthorized(signature === null ? "no-signature" : "bad-signature");
  }
  const delivery = request.headers.get("x-github-delivery");
  const event = request.headers.get("x-github-event");
  if (!delivery || !event)
    return badRequest("配送の ID か出来事の種類がありません", "missing-header");
  const payload = parsePayload(raw, request.headers.get("content-type"));
  if (payload === undefined) return badRequest("本文が JSON ではありません", "bad-body");
  const scoped = await admit(env, { delivery, event, payload }, fetcher);
  return scoped instanceof Response ? scoped : { env: scoped, delivery, event, payload };
}

function storedAnswer(done: { duplicate: boolean; keep: boolean; deferred: boolean }): object {
  if (done.duplicate) return { stored: false, duplicate: true };
  if (!done.keep) return { stored: false, skipped: true };
  return done.deferred ? { stored: true, deferred: true } : { stored: true };
}

/**
 * POST /github: 署名が合えば、出来事の残す項目だけを D1 に入れる。
 * 署名が合わなければ 401 で、何も入れない。同じ配送の ID は、2 回めは入れずに 200 を返す。
 * 番の出来事に直せるもの・PR の事実は、オーケストレーターへ直に渡す（重複はオーケストレーターが配送の ID で捨てる）。見直しが読まないチェックは渡さず、
 * その記録（check_results）も github_events と同じ batch で書く（core/checks.ts）。開いている PR の見直しの合図だけは渡す（signalDraftCheck。commit status も同じで、signalDraftStatus）。
 * 送り手（sender）では捨てない（人もオーケストレーターも同じアカウントで動く。出来事はオーケストレーターの見直しの合図にするだけ）。
 * 受け口で決まる捨てる理由（src/github/core/github.ts の ignoredReason）は、
 * `ignored` に残す（`own` は残さない。NULL）。
 * author_association で数えなかった「変更を求める」レビューと、答え待ちの Issue への答えのコメントは、書き手の書き込みの権限を
 * 確かめる（askWriter）。権限があれば番の出来事にし、無い・聞けなければ no-permission のまま残す（結果は `permission_check` に
 * 書く）。答えのコメントの書き手を聞けなければ、聞き直す人を付けた answered をオーケストレーターへ渡す（オーケストレーターが見直しで聞き直す）。
 * D1 に書けなければ、記録はオーケストレーターの送り待ちに積み（D1 が戻ったら書く）、出来事はそのままオーケストレーターへ渡す（`deferred: true` を返す）。
 * オーケストレーターに届かなければ受け箱（`director_inbox`）に入れ、毎時の Cron が渡し直す。番の出来事をオーケストレーターへ渡せなければ 500。
 * 事実だけの出来事（PR・チェック・レビューの事実。番は動かさない）は、受け箱に入れられれば 200 を返す。
 * 記録を D1 にもオーケストレーターにも残せなければ 500。
 * 番の出来事にも事実にもならず、Issue の出来事でもなく、捨てた理由も無い出来事（コメント・チェックの途中経過など）は、
 * github_events に書かず `{ stored: false, skipped: true }` を返す（D1 の 1 日の書き込みの上限のため）。手元の記録のコメントは
 * local_findings・local_checks・local_activities に（keepFindings）、手元の CI の記録のコメントは local_ci_checks に（keepLocalCi）、方針の案のコメントは policy_proposals に写す（keepProposal）。オーケストレーターへ渡す出来事（土台が進んだ合図）は、書かなくても渡す。
 */
export async function handleGithub(
  request: Request,
  worker: Env,
  fetcher: typeof fetch = fetch,
  permissionTimeoutMs = PERMISSION_TIMEOUT_MS,
): Promise<Response> {
  const opened = await openEvent(request, worker, fetcher);
  if (opened instanceof Response) return opened;
  const { env, delivery, event, payload } = opened;
  const receivedAt = Date.now();
  const check = await checkAuthor(opened, fetcher, permissionTimeoutMs);
  const reading = classifyEvent(opened, receivedAt, check);
  const { turn, fact, task, ignored, direct } = reading;

  // 読まれない出来事（番にも事実にもならず、捨てた理由も無い）は D1 に書かない（core/d1-writes.ts）
  const keep = keepGithubEvent({
    turn: turn !== null,
    fact: fact !== null,
    task: task !== null,
    ignored: ignored !== null,
  });
  const saved = keep
    ? await saveRecords(env, delivery, eventRecords(opened, receivedAt, reading), check)
    : { duplicate: false, deferred: false };
  if (saved === null) return json({ error: "記録を残せませんでした" }, 500);

  await askIssueWrites(env, event, payload, delivery);
  await askLabels(env, event, payload, delivery);
  await askFollowUps(opened);
  await askApprovalCheck(env, event, payload, delivery);
  await askPullRisk(opened);
  await askProtectionsCheck(env, event, payload, delivery);
  await askChecksPassed(opened);
  const delivered = { event, payload, delivery, receivedAt };
  const isWriter = (login: string) => askWriter(env, login, fetcher, permissionTimeoutMs);
  await keepFindings(env, delivered, isWriter);
  await keepLocalCi(env, delivered, isWriter);
  await keepProposal(env, delivered, isWriter);
  await keepOutcomes(env, delivered);

  // D1 に書かない出来事・D1 で重複した出来事でも、オーケストレーターへ渡すものは渡す
  const moving = deliveryInput(
    turn,
    // オーケストレーターが回の持ち主を決める材料（送り手・担当者・作った人。src/flow/core/person.ts）
    turn ? peopleOf(event, payload) : null,
    direct ? null : fact,
    // 土台のブランチが進んだ（土台へ向けた PR のマージ・土台への送り）。オーケストレーターが、開いた PR のある Issue を見直す
    baseAdvanced(event, payload, namingOf(env)),
  );
  const input = moving ?? assigneeChange(event, payload, receivedAt);
  const handed = input === null ? "delivered" : await handEvent(env, delivery, input, receivedAt);
  if (handed instanceof Response) return handed;
  await signalDraftCheck(env, fact, delivery);
  await signalDraftStatus(opened);
  return json(
    storedAnswer({
      duplicate: saved.duplicate || handed === "duplicate",
      keep,
      deferred: saved.deferred,
    }),
  );
}

/** 書き手の権限を聞いた結果（`permission_check` の値）。聞く相手がいない出来事は null */
async function checkAuthor(
  { env, event, payload }: OpenedEvent,
  fetcher: typeof fetch,
  timeoutMs: number,
): Promise<PermissionCheck | null> {
  const author = writerToAsk(event, payload, namingOf(env));
  if (author === null) return null;
  const writer = await askWriter(env, author, fetcher, timeoutMs);
  if (writer === null) return "unverified";
  return writer ? "write" : "denied";
}

function classifyEvent(
  { env, event, payload }: OpenedEvent,
  receivedAt: number,
  check: PermissionCheck | null,
): EventReading {
  const naming = namingOf(env);
  const fact = prFact(event, payload, naming);
  // 番の出来事の時刻は GitHub で起きた時刻（読めなければ受けた時刻）。古い出来事で番が巻き戻らないため
  const turn = toTurnEvent(
    event,
    payload,
    githubEventTime(event, payload) ?? receivedAt,
    { writer: check === "write", unverified: check === "unverified" },
    naming,
  );
  const direct = turn === null && writesCheckDirectly(fact, naming, forwardsAllChecks(env));
  return {
    ignored: check === "write" ? null : ignoredReason(event, payload, naming),
    fact,
    task: taskLabels(event, payload),
    turn,
    direct: direct ? fact : null,
  };
}

/** 出来事をオーケストレーターへ渡す。渡せなかったとみなすときは、500 の答えを返す */
async function handEvent(
  env: Env,
  delivery: string,
  input: InboxInput,
  receivedAt: number,
): Promise<Handover | Response> {
  const handed = await handOver(env, delivery, input, receivedAt);
  // 事実だけの出来事は、受け箱に入れられれば 200 を返す（番は動かさない。毎時の Cron が渡し直す）
  if (handed === "failed" || (handed === "inbox" && input.event !== null)) {
    return json({ error: "オーケストレーターへ渡せませんでした" }, 500);
  }
  return handed;
}

/**
 * 子の Issue が閉じたら親を閉じてよいかの確かめを、閉じた親に開いた子ができたら親を開け直してよいかの確かめを、写しのキューに
 * 積む（受け手は src/dispatch/parent-issue.ts）。積めなくても受け口は落とさない（番の出来事の扱いを止めない。親は人が閉じ・
 * 開けられる。開け直しは毎時の突き合わせも拾う）。分割の案を認めるコメントも、ここで積む（受け手は split-issue.ts。積めなければ、
 * 人がもう一度コメントする）。空の担当者を確かめる頼みは、親を開け直す頼みと同じ出来事（子の開き直し）でも要るので、並べて積む
 * （受け手は working-assignee.ts。毎時の突き合わせも拾う）
 */
async function askIssueWrites(
  env: Env,
  event: string,
  payload: unknown,
  delivery: string,
): Promise<void> {
  const bodies = [
    parentIssueRequestOf(event, payload) ??
      parentReopenRequestOf(event, payload) ??
      splitRequestOf(event, payload),
    workingAssigneeRequestOf(event, payload),
  ];
  await askWrites(env, bodies, "親の Issue の確かめ・分割・担当者", delivery);
}

/** null は除いて、写しのキューに積む。積めなくても投げない */
async function askWrites(
  env: Env,
  bodies: readonly (object | null)[],
  what: string,
  delivery: string,
): Promise<void> {
  const requests = bodies.flatMap((body) => (body === null ? [] : [{ body }]));
  if (requests.length === 0) return;
  try {
    await env.GITHUB_SYNC_QUEUE.sendBatch(requests);
  } catch (error) {
    console.error("写しのキューに頼みを積めませんでした", what, delivery, requests, error);
  }
}

/** 積めなくても受け口は落とさない（ラベルの無い Issue が残るだけで、人もリファインメントの回も付けられる） */
async function askLabels(
  env: Env,
  event: string,
  payload: unknown,
  delivery: string,
): Promise<void> {
  const request = issueLabelRequestOf(event, payload);
  if (request === null) return;
  try {
    await env.ISSUE_LABEL_QUEUE.send(request);
  } catch (error) {
    console.error("Issue のラベル付けを積めませんでした", delivery, request, error);
  }
}

/** 積めなくても受け口は落とさない（この commit の判定の記録が抜けるだけ） */
async function askPullRisk({ env, event, payload, delivery }: OpenedEvent): Promise<void> {
  const request = pullRiskRequestOf(event, payload, namingOf(env).baseBranch);
  if (request === null) return;
  try {
    await env.ISSUE_LABEL_QUEUE.send(request);
  } catch (error) {
    console.error("PR の危なさの判定を積めませんでした", delivery, request, error);
  }
}

const delayed = (body: object | null, delaySeconds: number): MessageSendRequest[] =>
  body === null ? [] : [{ body, delaySeconds }];

const threadsRequestOf = ({ env, event, payload }: OpenedEvent) =>
  judgesReviewThreads(env) ? reviewThreadsRequestOf(event, payload, namingOf(env)) : null;

/** 作った側の続きの操作（証拠の置き直し・担当者を足す・返信の後の push）か、GitHub の数の計算し直し（外した・閉じた前提）を待ってから確かめる頼み */
function followUpsOf(opened: OpenedEvent): MessageSendRequest[] {
  const { event, payload } = opened;
  return [
    ...delayed(approvalRecallRequestOf(event, payload), APPROVAL_RECALL_DELAY_SECONDS),
    ...delayed(evidenceCheckRequestOf(event, payload), EVIDENCE_CHECK_DELAY_SECONDS),
    ...delayed(pullAssigneeRequestOf(event, payload), PULL_ASSIGNEE_DELAY_SECONDS),
    ...delayed(threadsRequestOf(opened), REVIEW_THREADS_DELAY_SECONDS),
    ...delayed(unblockedRequestOf(event, payload), UNBLOCKED_DELAY_SECONDS),
    ...delayed(dependentsRequestOf(event, payload), UNBLOCKED_DELAY_SECONDS),
  ];
}

/** 積めなくても受け口は落とさない（承認の外し直しは次の push か開き直しで、証拠の印は次の push か Ready で、担当者は毎時の突き合わせで、判定の要るスレッドは次の返信か push か検査の終わりで、また積む。前提の外れた・閉じた Issue は毎時の突き合わせが拾う） */
async function askFollowUps(opened: OpenedEvent): Promise<void> {
  const requests = followUpsOf(opened);
  if (requests.length === 0) return;
  try {
    await opened.env.GITHUB_SYNC_QUEUE.sendBatch(requests);
  } catch (error) {
    console.error(
      "承認の外し直し・証拠の印・担当者・判定の要るスレッド・前提の外れた・閉じた Issue の確かめを積めませんでした",
      opened.delivery,
      requests,
      error,
    );
  }
}

/** 積めなくても受け口は落とさない */
async function askApprovalCheck(
  env: Env,
  event: string,
  payload: unknown,
  delivery: string,
): Promise<void> {
  const request = approvalCheckRequestOf(event, payload);
  await askWrites(env, [request], "承認の要否の確かめ", delivery);
}

/** 積めなくても受け口は落とさない（毎時の突き合わせがまた積む） */
async function askProtectionsCheck(
  env: Env,
  event: string,
  payload: unknown,
  delivery: string,
): Promise<void> {
  if (!usesTrunkMergeProtection(env)) return;
  const request = protectionsCheckRequestOf(event, payload);
  await askWrites(env, [request], "マージの決まりの判定", delivery);
}

/**
 * オーケストレーターへ渡すもの。PR・チェック・レビューの事実は、番の出来事と同じ道（オーケストレーターの Durable Object → その記録）で D1 の表に書く。
 * 番の出来事にならない出来事（PR に commit を積んだなど）も、事実だけを渡す（Issue を引けなければ 0）
 */
function deliveryInput(
  turn: IssueTurnEvent | null,
  people: People | null,
  fact: PrFact | null,
  moved: boolean,
): InboxInput | null {
  const pull = fact === null ? {} : { pull: fact };
  const base = moved ? { baseMoved: true as const } : {};
  if (turn) return { ...turn, ...(people ? { people } : {}), ...pull, ...base };
  if (fact) return { issue: fact.issue ?? 0, event: null, pull: fact, ...base };
  return moved ? { issue: 0, event: null, ...base } : null;
}

/** 担当者を付けた・外した出来事。番の出来事にならないので、回の持ち主の材料だけを渡す */
function assigneeChange(event: string, payload: unknown, receivedAt: number): InboxInput | null {
  const people = peopleOf(event, payload);
  const { issue } = githubRecord(event, payload);
  if (people?.change === undefined || issue === null) return null;
  const at = githubEventTime(event, payload) ?? receivedAt;
  return { issue, event: null, people: { ...people, at } };
}

/** 型の Env に無い（wrangler.jsonc に書かない任意の変数） */
function forwardsAllChecks(env: Env): boolean {
  return (env as unknown as Record<string, unknown>)["INGEST_FORWARD_ALL_CHECKS"] === "true";
}

/**
 * 書き手の権限を GitHub に聞くのを待つ長さ（ミリ秒）。GitHub の Webhook は 10 秒で切れるので、返らない問い合わせで
 * 出来事ごと落とさないよう、その前に諦めて「聞けなかった（unverified）」にする
 */
export const PERMISSION_TIMEOUT_MS = limitMs("permission-wait");

/**
 * レビュー・答えのコメントの書き手に、このリポジトリへの書き込みの権限があるか。true・false、聞けなければ null。
 * まずオーケストレーターが覚えている答え（人ごとに PERMISSION_CACHE_MS の間）を使い、無ければ GitHub に聞いて、聞けた答えをオーケストレーターに覚えさせる。
 * オーケストレーターに届かなくても、GitHub には聞く（覚えられないだけ）。
 */
async function askWriter(
  env: Env,
  login: string,
  fetcher: typeof fetch,
  timeoutMs: number,
): Promise<boolean | null> {
  const director = directorOf(env);
  try {
    const cached = await director.reviewerPermission(login);
    if (cached !== null) return cached;
  } catch (error) {
    console.error("覚えている書き手の権限をオーケストレーターに聞けませんでした", error);
  }
  const writer = await fetchWriter(env, login, fetcher, { timeoutMs });
  if (writer === null) return null;
  try {
    await director.rememberPermission(login, writer);
  } catch (error) {
    console.error("書き手の権限をオーケストレーターに覚えさせられませんでした", error);
  }
  return writer;
}

/**
 * 生存の知らせに Issue と回が無いとき（Routine では起動ごとに付けられない）、セッションの ID から、オーケストレーターが知っている回の
 * heartbeat にする（`/claim` で名乗ったセッションが、今その回を取っているときだけ）。オーケストレーターに聞けなければ heartbeat にしない。
 */
async function sessionTurn(
  env: Env,
  signal: Signal,
  receivedAt: number,
): Promise<IssueTurnEvent | null> {
  if (signal.kind !== "alive" || (signal.issue !== null && signal.round !== null)) return null;
  try {
    const found = await directorOf(env).sessionRun(signal.sessionId);
    if (!found) return null;
    return {
      issue: found.issue,
      event: { type: "heartbeat", run: found.run, at: receivedAt },
    };
  } catch (error) {
    console.error("セッションの回をオーケストレーターに聞けませんでした", error);
    return null;
  }
}

/** 知らせを D1 に書き、書けなければオーケストレーターの送り待ちに積む。どちらかに残せたら true */
async function keepSignal(env: Env, signal: Signal, receivedAt: number): Promise<boolean> {
  // 知らせの round（外から届く名前。指示文と環境変数を替えないため変えない）は、回の列 run に入れる。
  // オーケストレーターの送り待ちから 2 回書いても 1 行になるよう、同じセッション・時刻・受けた時刻・種類・フック・道具の行があれば入れない
  // （索引 session_signals_session で引く）
  const signalRecord = (column: "run" | "round"): RecordStatement => ({
    sql: `INSERT INTO session_signals
         (kind, session_id, hook, tool, issue, ${column}, at, received_at, repository)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
       WHERE NOT EXISTS (
         SELECT 1 FROM session_signals
         WHERE session_id = ?2 AND at = ?7 AND received_at = ?8 AND kind = ?1 AND hook = ?3
           AND tool IS ?4 AND repository = ?9
       )`,
    params: [
      signal.kind,
      signal.sessionId,
      signal.hook,
      signal.tool,
      signal.issue,
      signal.round,
      signal.at,
      receivedAt,
      repositoryOf(env),
    ],
  });
  try {
    await withRunColumn((column) => {
      const record = signalRecord(column);
      return env.DB.prepare(record.sql)
        .bind(...record.params)
        .run();
    });
    return true;
  } catch (error) {
    console.error("知らせを D1 に書けないので、送り待ちに積みます", error);
    try {
      await directorOf(env).defer([signalRecord("run")]);
      return true;
    } catch (deferError) {
      console.error("知らせを D1 にも送り待ちにも残せませんでした", deferError);
      return false;
    }
  }
}

/**
 * POST /signal: 鍵（`X-Factory-Signal-Key`。無ければ `Authorization: Bearer <鍵>`）が合えば、知らせを D1 に入れる（本文の round は列 run へ）。合わなければ 401。
 * Issue と回のある生存の知らせは、オーケストレーターへ直に渡す（AI の番の期限を延ばす。配送の ID は `signal:<乱数>`）。
 * オーケストレーターに届かなければ受け箱に入れ（毎時の Cron が渡し直す）、500 を返す。
 * D1 に書けなければ、知らせの記録はオーケストレーターの送り待ちに積む。D1 にもオーケストレーターにも残せなければ 500。
 */
export async function handleSignal(request: Request, env: Env): Promise<Response> {
  const keyFailure = await checkKey(env.SIGNAL_KEY, credential(request, SIGNAL_KEY_HEADER));
  if (keyFailure) return unauthorized(keyFailure);

  let input: unknown;
  try {
    input = await request.json();
  } catch {
    return badRequest("本文が JSON ではありません", "bad-body");
  }
  const signal = parseSignal(input);
  if (!signal) return badRequest("知らせの形が合いません", "bad-shape");

  const receivedAt = Date.now();
  if (!(await keepSignal(env, signal, receivedAt))) {
    return json({ error: "記録を残せませんでした" }, 500);
  }
  const turn =
    signalToTurnEvent(signal, receivedAt) ?? (await sessionTurn(env, signal, receivedAt));
  if (turn) {
    const handed = await handOver(env, `signal:${crypto.randomUUID()}`, turn, receivedAt);
    if (handed !== "delivered" && handed !== "duplicate") {
      return json({ error: "オーケストレーターへ渡せませんでした" }, 500);
    }
  }
  return json({ stored: true });
}
