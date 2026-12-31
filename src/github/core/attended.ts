/**
 * 会話で進めた PR（人と進めるセッションが、オーケストレーターの App に作らせたもの）の今の姿。ブランチの名前から Issue を引けないので、
 * PR の番号をそのまま台帳の番号にする（GitHub の Issue と PR は番号が重ならない）。
 * 中身は会話が進めるので、直しの決め手は土台との衝突だけ（CI とレビューは通ったものとして渡す）。CI とレビューと門のチェックを
 * 読むのは、draft を Ready にしてよいかを決めるときだけ
 */
import { LABELS } from "../../flow/core/labels.ts";
import {
  DEFAULT_NAMING,
  matchBranch,
  type Naming,
  safeBranch,
} from "../../repository/core/naming.ts";
import type { Check } from "./check-state.ts";
import { ownPull } from "./github.ts";
import {
  type Observed,
  type ObservedPull,
  readChangesRequested,
  readChecks,
  readMergeable,
} from "./observe.ts";
import { nested, present, type Pull, pullShape, read, rows, text } from "./schema.ts";

const peopleShape = nested({
  labels: rows(nested({ name: text })),
  assignees: rows(nested({ login: text })),
});

const same = (a: string | null, b: string): boolean => a?.toLowerCase() === b.toLowerCase();

/**
 * オーケストレーターの App が作り、このリポジトリのブランチから土台へ向けた PR だけ。人の名前の PR は、手で書いているものと
 * 見分けられないので触らない。Issue のブランチの PR は、その Issue の台帳が受け持つ
 */
function attendable(pull: Pull, naming: Naming): boolean {
  return (
    unboundOwn(pull, naming) && pull.base.ref === naming.baseBranch && safeBranch(pull.head.ref)
  );
}

const unboundOwn = (pull: Pull, naming: Naming): boolean =>
  ownPull(pull) &&
  same(pull.user.login, naming.prAuthor) &&
  matchBranch(pull.head.ref, naming) === null;

/**
 * 触るファイルの重なりに数える会話の PR なら、その頭の commit（数えなければ null）。直しを受け持つ条件（attendable）と違い、土台は
 * 問わない（積んだ PR も、土台に入るときに実装と衝突しうる）
 */
export function countedHead(json: unknown, naming: Naming = DEFAULT_NAMING): string | null {
  const pull = read(pullShape, json);
  return pull?.state === "open" && unboundOwn(pull, naming) ? pull.head.sha : null;
}

const names = (list: (string | null)[]): string[] => [...new Set(list.filter(present))];

/** ラベルと担当者 */
function peopleOn(json: unknown): Pick<Observed, "labels" | "assignees"> {
  const people = read(peopleShape, json);
  return {
    labels: names((people?.labels ?? []).map((l) => l?.name ?? null)),
    assignees: names((people?.assignees ?? []).map((a) => a?.login ?? null)),
  };
}

const PASSED: Check = { state: "success", completedAt: null };

/**
 * `GET /repos/{owner}/{repo}/pulls/{n}` の答えから読む。直しを受け持てない PR は outside にし、衝突を読まない（受け持った後で
 * 向き先が替わったときに、台帳の回と人待ちを終えられるように、姿は返す）
 */
export function readAttended(json: unknown, naming: Naming = DEFAULT_NAMING): Observed | null {
  const pull = read(pullShape, json);
  if (pull === null) return null;
  const { number, head } = pull;
  if (number === null || head.sha === null) return null;
  return {
    issue: number,
    open: pull.state === "open",
    closedAt: pull.closed_at,
    ...peopleOn(json),
    status: null,
    fields: {},
    pull: observedPull(json, { ...pull, number }, head.sha, !attendable(pull, naming)),
  };
}

const openDraft = (pull: ObservedPull): boolean =>
  pull.state === "open" && pull.draft && pull.attended?.outside !== true;

const unconflicted = (pull: ObservedPull): boolean => !pull.conflict && !pull.conflictPending;

/**
 * Ready にしてよいか決めるために、チェックとレビューを読む draft か。next:human は「自動で触らない」印なので、Ready にもしない。
 * wasReady: 一度 Ready になった頭の commit か（今 draft なら人が戻したので、同じ頭では、また Ready にしない）
 */
export function maybeReady(
  observed: Observed,
  wasReady: (sha: string) => boolean,
): observed is Observed & { pull: ObservedPull } {
  const { pull, labels } = observed;
  if (pull === null || labels.includes(LABELS.human)) return false;
  return openDraft(pull) && unconflicted(pull) && !wasReady(pull.headSha);
}

/**
 * waiting: 検査とレビューは通ったが、門のチェックが欠けている（待つ長さは、通った時刻から数える）。
 * unfinished: 検査かレビューが付いていない・終わっていない
 */
type Readiness = {
  ready: boolean;
  unfinished: boolean;
  waiting: Pick<ObservedPull, "ci" | "review" | "gateMissing"> | null;
};

/**
 * 頭の commit の検査とレビューが、Issue のブランチの PR を Ready にするときと同じ条件で通ったか。knownGates（このリポジトリの
 * PR に最近付いた門のチェック）が欠けている間は、Ready にしない
 */
export function readyToReview(
  reads: {
    checks?: unknown;
    reviews?: unknown;
    writers: ReadonlySet<string>;
    knownGates?: readonly string[] | undefined;
  },
  headSha: string,
  naming: Naming = DEFAULT_NAMING,
): Readiness {
  const { ci, review, queueFailed, gateMissing, unfinished } = readChecks(
    reads.checks,
    naming,
    reads.knownGates,
    true,
  );
  const green = !queueFailed && [ci, review].every((c) => c.state === "success");
  if (!green || readChangesRequested(reads.reviews, headSha, reads.writers, naming) !== null) {
    return { ready: false, unfinished, waiting: null };
  }
  if (gateMissing.length === 0) return { ready: true, unfinished, waiting: null };
  return { ready: false, unfinished, waiting: { ci, review, gateMissing } };
}

/** Ready にする直前に読み直した PR の答えが、まだ受け持てる形で、止める印が無いか */
export function stillAttended(json: unknown, naming: Naming = DEFAULT_NAMING): boolean {
  const pull = read(pullShape, json);
  if (pull === null || !attendable(pull, naming)) return false;
  return !peopleOn(json).labels.includes(LABELS.human);
}

function stateOf(pull: Pull): ObservedPull["state"] {
  if (pull.state === "open") return "open";
  return pull.merged_at === null ? "closed" : "merged";
}

function observedPull(
  json: unknown,
  pull: Pull & { number: number },
  headSha: string,
  outside: boolean,
): ObservedPull {
  const state = stateOf(pull);
  const mergeable = state === "open" && !outside ? readMergeable(json, headSha) : "clean";
  return {
    number: pull.number,
    state,
    draft: pull.draft === true,
    headSha,
    closedAt: pull.closed_at,
    ci: PASSED,
    review: PASSED,
    changesRequestedAt: null,
    conflict: mergeable === "conflict",
    conflictPending: mergeable === "unknown",
    reopenedAt: null,
    queueFailed: false,
    queueLeft: false,
    behind: false,
    attended: { quietAt: null, outside },
  };
}
