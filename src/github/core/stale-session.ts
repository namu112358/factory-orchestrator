import * as v from "valibot";

import { LABELS } from "../../flow/core/labels.ts";
import { limitMs } from "../../flow/core/limits.ts";
import { loginKey } from "../../flow/core/person.ts";
import { REVIEW_WRITERS } from "../../flow/core/rules.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { linkedIssues } from "./linked.ts";
import { id, isoTime, nested, present, read, rows, text } from "./schema.ts";

/**
 * 会話のセッションが付けた `state:working` が、会話の止まった後も残っていれば外す頼み。毎時の突き合わせ（reconcile）が積み、
 * 写しの受け手（dispatch）が Issue を引き直して書く。残すと、AI の回がその Issue をずっと拾わない
 */
const StaleSessionRequestSchema = record({ kind: v.literal("stale-session"), issue: positiveInt });

export type StaleSessionRequest = v.InferOutput<typeof StaleSessionRequestSchema>;

export const isStaleSessionRequest = (x: unknown): x is StaleSessionRequest =>
  v.is(StaleSessionRequestSchema, x);

/** 週末をまたいでも外れない長さ。外れた後は、整えの回がその Issue を拾いうる */
export const STALE_SESSION_MS = limitMs("stale-session");

const DAYS = STALE_SESSION_MS / 86_400_000;

const issueShape = record({
  number: id,
  /** PR の行は、この欄がある（値は問わない） */
  pull_request: v.optional(v.unknown()),
  state: text,
  labels: rows(nested({ name: text })),
  created_at: isoTime,
  updated_at: isoTime,
});

type IssueRow = v.InferOutput<typeof issueShape>;

const working = (issue: IssueRow): boolean =>
  issue.state === "open" &&
  issue.pull_request === undefined &&
  issue.labels.some((l) => l?.name === LABELS.working);

/**
 * 開いている Issue の一覧（`GET /repos/{owner}/{repo}/issues?state=open` のすべてのページの行）から、頼みを作る。
 * 更新の時刻では絞らない（オーケストレーター自身の書き込みでも進む）。止まったかは、受け手が出来事を読んで決める
 */
export function staleSessionRequests(json: readonly unknown[], now: number): StaleSessionRequest[] {
  return v
    .parse(rows(issueShape), json)
    .filter(present)
    .filter((r) => working(r) && quiet(r.created_at ?? now, now))
    .flatMap((r) => (r.number === null ? [] : [{ kind: "stale-session", issue: r.number }]));
}

const quiet = (at: number, now: number): boolean => now - at >= STALE_SESSION_MS;

/** 引き直した Issue の動いた時刻。印の付いた、開いている Issue でなければ null */
export function workingSession(json: unknown): { updatedAt: number | null } | null {
  const issue = read(issueShape, json);
  return issue !== null && working(issue) ? { updatedAt: issue.updated_at } : null;
}

/** `GET /issues/{n}/timeline` の行。actor が無く user のある出来事もある */
const eventShape = record({
  event: text,
  label: nested({ name: text }),
  created_at: isoTime,
  /** コメントを書き直した時刻 */
  updated_at: isoTime,
  actor: nested({ login: text }),
  user: nested({ login: text }),
  author_association: text,
  body: text,
  source: nested({
    issue: nested({
      number: id,
      pull_request: v.optional(v.unknown()),
      state: text,
      closed_at: isoTime,
      body: text,
      repository: nested({ full_name: text }),
    }),
  }),
});

type EventRow = v.InferOutput<typeof eventShape>;

const mergedShape = nested({ merged_at: isoTime });

/**
 * 開いているか、閉じてから STALE_SESSION_MS たっていない PR からの参照か。PR の動きは Issue の出来事に出ない。承認を何日も待つ
 * PR と、マージの後に会話の AI が結果を書くまでの間を守るため、結び方（`Closes`・`Refs`）は問わない
 */
function fromLivePull({ source: { issue: from } }: EventRow, now: number): boolean {
  if (from.pull_request === undefined) return false;
  return from.state === "open" || !quiet(from.closed_at ?? now, now);
}

/** この Issue を結んだ、マージ済みの PR の番号。ほかのリポジトリの PR の `#1` は、そのリポジトリの Issue を指す */
function mergedLink({ source }: EventRow, { issue, repository }: SessionAt): number | null {
  const from = source.issue;
  if ((read(mergedShape, from.pull_request)?.merged_at ?? null) === null) return null;
  if (from.repository.full_name?.toLowerCase() !== repository.toLowerCase()) return null;
  return linkedIssues(from.body, repository).includes(issue) ? from.number : null;
}

const MERGED_MARK = "<!-- routines-metrics:merged-session -->";

/** 個人のトークンで書いたものも見分ける。外の人が印を写しても、知らせたことにはしない */
const isNote = (row: EventRow, own: boolean): boolean =>
  row.body?.startsWith(MERGED_MARK) === true &&
  (own || REVIEW_WRITERS.includes(row.author_association ?? ""));

/** 出来事の時刻と、更新の時刻のずれ */
const DRIFT_MS = 60_000;

type SessionAt = { issue: number; repository: string };

export type SessionFacts = SessionAt & {
  /** Issue の更新の時刻 */
  updatedAt: number | null;
  /** オーケストレーターのほかのだれかが、Issue の本文か題を最後に直した時刻。無ければ null */
  editedAt: number | null;
  /** オーケストレーターの App の bot の login。分からなければ null（どの書き込みも動きに数える） */
  own: string | null;
};

/**
 * keep: 触らない。release: 印を外すだけ。ask: 人の番にする（pulls はマージ済みの結ばれた PR・told は理由のコメントをもう
 * 書いたか・markedAt は今の印を付けた時刻。出来事に無ければ null）
 */
export type SessionVerdict =
  | { kind: "keep"; reason: "moved" | "live-pull" }
  | { kind: "release" }
  | { kind: "ask"; pulls: number[]; told: boolean; markedAt: number | null };

/**
 * この Issue への書き込みでない出来事（ほかの Issue・PR・commit からの参照と結び、名指しされた人の側の記録）。更新の時刻も進まない。
 * 数えると、よく参照される Issue の印がいつまでも残る
 */
const NOT_WRITES: ReadonlySet<string | null> = new Set([
  "cross-referenced",
  "referenced",
  "mentioned",
  "subscribed",
  "blocking_added",
  "blocking_removed",
]);

type Move = { at: number; own: boolean; note: boolean };

/** 理由のコメントの直後の next:human は、知らせの続きで付けたもの。個人のトークンで書いても、受け直しが止まらないようにする */
function isHandover(row: EventRow, before: EventRow | undefined): boolean {
  if (before === undefined || !isNote(before, false)) return false;
  return row.event === "labeled" && row.label.name === LABELS.human;
}

function moveOf(
  row: EventRow,
  own: string | null,
  { before, now }: { before: EventRow | undefined; now: number },
): Move {
  const actor = row.actor.login ?? row.user.login;
  const mine = own !== null && actor !== null && loginKey(actor) === loginKey(own);
  const note = isNote(row, mine);
  return {
    // 時刻を読めない出来事は、今の動きと読む
    at: Math.max(row.created_at ?? now, row.updated_at ?? 0),
    own: mine || note || isHandover(row, before),
    note,
  };
}

/** オーケストレーター自身の書き込みを除いた、最後の動き。どの出来事よりも後の更新は、だれのものか分からないので動きに数える */
function lastMove(moves: readonly Move[], { updatedAt, editedAt }: SessionFacts): number {
  let all = 0;
  let others = editedAt ?? 0;
  for (const { at, own } of moves) {
    all = Math.max(all, at);
    if (!own) others = Math.max(others, at);
  }
  const unexplained = updatedAt !== null && updatedAt > all + DRIFT_MS;
  return unexplained ? Math.max(others, updatedAt) : others;
}

/** 印を最後に付けた時刻 */
function markedAt(events: readonly EventRow[]): number | null {
  const marks = events
    .filter((row) => row.event === "labeled" && row.label.name === LABELS.working)
    .map((row) => row.created_at)
    .filter(present);
  return marks.length === 0 ? null : Math.max(...marks);
}

/** timeline のすべての行から、止まった会話の印をどうするかを決める */
export function judgeSession(
  timeline: readonly unknown[],
  facts: SessionFacts,
  now: number,
): SessionVerdict {
  const events = v.parse(rows(eventShape), timeline).filter(present);
  const writes = events.filter((row) => !NOT_WRITES.has(row.event));
  const moves = writes.map((row, i) => moveOf(row, facts.own, { before: writes[i - 1], now }));
  const last = lastMove(moves, facts);
  if (!quiet(last, now)) return { kind: "keep", reason: "moved" };
  if (events.some((row) => fromLivePull(row, now))) return { kind: "keep", reason: "live-pull" };
  const pulls = events.map((row) => mergedLink(row, facts)).filter(present);
  if (pulls.length === 0) return { kind: "release" };
  const told = moves.some((m) => m.note && m.at >= last);
  return { kind: "ask", pulls: [...new Set(pulls)], told, markedAt: markedAt(events) };
}

export const staleSessionComment = (): string =>
  [
    "<!-- routines-metrics:stale-session -->",
    `${DAYS} 日のあいだ、この Issue にも、触れている PR にも動きが無いので、\`${LABELS.working}\` を外しました。この後、AI の回がこの Issue を拾うことがあります。`,
    "",
    `- 会話で続けるなら、\`${LABELS.working}\` を付け直してください。`,
    "- 終わっているなら、結果をコメントに書いて閉じてください。",
  ].join("\n");

export function mergedSessionComment(pulls: readonly number[]): string {
  const merged = pulls.map((n) => `#${n}`).join("・");
  return [
    MERGED_MARK,
    `${DAYS} 日のあいだ動きが無く、この Issue に結ばれた PR（${merged}）はマージ済みです。終わったのか、残りがあるのかが分からないので、\`${LABELS.working}\` を外し、\`${LABELS.human}\` を付けて、人の番にします。`,
    "",
    "- 終わっているなら、この Issue を閉じてください。",
    `- 残りがあるなら、残りをこの Issue に書いてください。AI に任せるなら、\`${LABELS.implement}\`（整え直すなら \`${LABELS.refine}\`）を付けてから \`${LABELS.human}\` を外してください。`,
    `- 会話で続けるなら、\`${LABELS.working}\` を付けてから \`${LABELS.human}\` を外してください。`,
  ].join("\n");
}
