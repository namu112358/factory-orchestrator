/**
 * 触るファイルの重なり。重なる仕事が動いている間は、実装に着手しない（Issue #763。軽い場所だけの重なりは除く）。分からないものは重なりに数えない
 * （止めない方に倒す）
 */
import { protectedFiles, type Protection } from "../../dispatch/core/protected-paths.ts";
import type { ReviewScope } from "../../flow/core/change-class.ts";
import { limitMs, limitOf } from "../../flow/core/limits.ts";
import type { AttendedReach } from "../../github/core/touches.ts";

/**
 * 動いている Issue（開いた PR がある・実装の回が動いている）か、会話の PR の触るファイル。settled: settledTouch・
 * attended: 会話の PR なら、どこまで読めているか
 */
export type LiveTouch = {
  issue: number;
  files: readonly string[];
  settled?: boolean;
  attended?: AttendedReach;
};

/** 会話の PR を数える上限。頭ごとの上限だけだと、毎日 push される PR が実装を止め続ける */
export const ATTENDED_HEAD_MS = limitMs("attended-head");
export const ATTENDED_PULL_MS = limitMs("attended-pull");

type AttendedSeen = { headSeenAt: number; pullSeenAt: number };

/** 会話の PR を重なりに数える期限（この時刻からは数えない） */
export const attendedUntil = (seen: AttendedSeen): number =>
  Math.min(seen.headSeenAt + ATTENDED_HEAD_MS, seen.pullSeenAt + ATTENDED_PULL_MS);

/** 会話の PR を、まだ重なりに数えるか */
export const attendedCounts = (seen: AttendedSeen, now: number): boolean =>
  now < attendedUntil(seen);

/**
 * 重なっても着手を待たせない場所。衝突が少なく、文書の食い違いは直しで戻せる（数字と理由は docs/design/director.md の
 * 「触るファイルが重なる仕事」）。空にすれば、どの重なりでも待たせる
 */
const LIGHT_PLACES: readonly string[] = ["docs/design/", "docs/layout.md"];

/** `/` で終わるものはディレクトリとして、その下を全部触るとみなす */
function touches(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.endsWith("/") && b.startsWith(a)) return true;
  return b.endsWith("/") && a.startsWith(b);
}

/** 重なる 2 つの一方は、もう一方の頭と同じなので、長いほうが狭い（実際に重なる場所） */
const narrower = (a: string, b: string): string => (a.length >= b.length ? a : b);

const isLight = (path: string): boolean =>
  LIGHT_PLACES.some((place) => path === place || (place.endsWith("/") && path.startsWith(place)));

/**
 * 番人のファイル（末尾の `/` は外す）。`.github/CODEOWNERS` との一致は test/core/overlap.test.ts が確かめる。衝突を直すと承認の
 * 取り直しが要るので、相手が Approve 待ちでも待たせる
 */
export const GUARDED_PATHS: readonly string[] = [
  ".mergify.yml",
  ".github",
  ".pullfrog/review.md",
  "docs/jobs/classify.md",
  ".claude/agents/factory-classify.md",
  "scripts/release-review.ts",
  "src/flow/core/change-class.ts",
  "src/github/core/approval-check.ts",
  "src/dispatch/approval-check.ts",
  "src/dispatch/core/approval.ts",
  "src/dispatch/protected-paths.ts",
  "src/dispatch/core/protected-paths.ts",
  "src/reconcile/approval-recheck.ts",
  "src/repository/repository.ts",
  "src/console/merge-mode-api.ts",
  "src/console/managers.ts",
  "src/console/core/merge-mode.ts",
  "src/console/policy-approvals-api.ts",
  "src/console/policy-proposals-api.ts",
  "src/console/core/policy-approval.ts",
  "src/github/core/approval-recall.ts",
  "src/dispatch/approval-recall.ts",
  "src/dispatch/core/approval-recall.ts",
  "src/dispatch/core/evidence.ts",
];

/** 番号の取り合いは、文字の衝突にならない */
const MIGRATIONS = "migrations/";

/**
 * Approve 待ちの相手を待たないときに、それでも待たせるファイル。null なら、Approve 待ちの相手でも待つ
 * （「レビューする対象」が「不可逆のみ」でなく、待っている Issue に AFK も効かない・PROTECTED_PATHS を読み切れない）。
 * away: 待っている Issue に AFK が効くか（台帳を読むので、答えが替わるときだけ引く）
 */
export function relaxedFor(
  scope: ReviewScope | undefined,
  protection: Protection,
  away: () => boolean,
): Protection | null {
  const unsure = protection.unread !== undefined || protection.unreadable.length > 0;
  if (unsure) return null;
  const relaxes = scope === "irreversible" || away();
  if (!relaxes) return null;
  return { ...protection, paths: [...GUARDED_PATHS, ...protection.paths] };
}

/** 待っている Issue の緩め方。settled: Approve 待ちの相手に使う relaxedFor・attended: 会話の PR に使う relaxedFor・away: AFK が効くか */
type Easing = {
  settled: Protection | null;
  attended: () => Protection | null;
  away: () => boolean;
};

export const easingFor = (
  scope: ReviewScope | undefined,
  protection: Protection,
  away: () => boolean,
): Easing => ({
  settled: relaxedFor(scope, protection, away),
  // 段は渡さない（渡すと、「不可逆のみ」のリポジトリで、AFK の効かない Issue まで会話の PR を待たなくなる）
  attended: () => relaxedFor(undefined, protection, away),
  away,
});

/** ディレクトリどうしの重なりは、中に待たせるファイルがあるか分からないので、待たせる */
const alwaysHolds = (path: string, always: Protection): boolean =>
  path.endsWith("/") ||
  path.includes(MIGRATIONS) ||
  protectedFiles(always, {
    from: "",
    files: [{ filename: path, previous_filename: null }],
    partial: false,
  }).length > 0;

/**
 * Approve 待ちで、中身がほぼ固まった相手か。full でない（見積もりで数えている）間は、番人のファイルや migrations/ を
 * 見落としうるので数えない
 */
export const settledTouch = (phase: string | null, full: boolean): boolean =>
  phase === "approve-wait" && full;

export function overlaps(a: readonly string[], b: readonly string[]): boolean {
  return a.some((x) => b.some((y) => touches(x, y)));
}

/** 待たせる重なりがあるか。軽い場所だけの重なりは数えない。always: これに当たる重なりだけを数える（null なら全部） */
export function overlapHolds(
  a: readonly string[],
  b: readonly string[],
  always: Protection | null,
): boolean {
  const holds = (path: string) => !isLight(path) && (always === null || alwaysHolds(path, always));
  return a.some((x) => b.some((y) => touches(x, y) && holds(narrower(x, y))));
}

/**
 * 会話の PR は、中身が固まったかを見分けられないので、AFK の効く Issue だけが、全部読めた相手を待たない。今の頭を読めなかった相手は、
 * 前の一覧で重なりが分かっても、ほかの Issue では数えない
 */
function attendedHolds(
  mine: readonly string[],
  files: readonly string[],
  reach: AttendedReach,
  easing: Easing,
): boolean {
  if (reach === "stale") return easing.away();
  return reach === "partial" || overlapHolds(mine, files, easing.attended());
}

function holdsBack(mine: readonly string[], live: LiveTouch, easing: Easing): boolean {
  const { files, settled, attended } = live;
  // 重ならない相手のために、AFK を台帳から引かない
  if (!overlapHolds(mine, files, null)) return false;
  if (attended !== undefined) return attendedHolds(mine, files, attended, easing);
  return !settled || overlapHolds(mine, files, easing.settled);
}

/** 着手を止めている Issue と会話の PR の番号（小さい順）。自分の見積もりが無ければ止めない */
export function blockersOf(
  issue: number,
  mine: readonly string[] | null,
  live: readonly LiveTouch[],
  easing: Easing,
): number[] {
  if (mine === null || mine.length === 0) return [];
  return live
    .filter((l) => l.issue !== issue && holdsBack(mine, l, easing))
    .map((l) => l.issue)
    .toSorted((a, b) => a - b);
}

/**
 * 台帳に覚える、見直した Issue の触るファイル。sha: PR の変更ファイルを読んだ頭の commit（見積もりなら null）・
 * full: files が、その頭の変更ファイルの全部（読めずに見積もりで数えていない・1 回で読める数を超えていない）
 */
type TouchRecord = {
  files: readonly string[] | null;
  sha: string | null;
  full: boolean;
  live: boolean;
};

/** 1 回で読む変更ファイルの数（github/observe.ts の per_page）。ここまで来たら、残りがあるかを見分けられない */
const MAX_READ_FILES = limitOf("read-page");

/** 読んだ変更ファイルが、その頭の全部か（読めなければ null） */
export const readInFull = (files: readonly string[] | null): boolean =>
  files !== null && files.length < MAX_READ_FILES;

/**
 * 見直した Issue の触るファイルと、動いているか。開いた PR があれば、その頭の変更ファイル（今読んだもの。読んでいなければ、
 * 同じ頭で前に読んだもの）。読めなかった・読んでいない頭なら見積もり。動いているのは、開いた PR があるか、実装の回が動いている（起動を含む）とき
 */
export function touchRecord(input: {
  pull: { headSha: string } | null;
  read: { sha: string; files: readonly string[] | null } | null;
  before: Omit<TouchRecord, "live">;
  estimate: readonly string[] | null;
  implementing: boolean;
}): TouchRecord {
  const { pull, read, before, estimate, implementing } = input;
  if (pull !== null) {
    // 読めなかった・空だったときも頭を覚える（同じ頭で読み直さない。見積もりで数える）
    if (read !== null && read.sha === pull.headSha) {
      const full = readInFull(read.files);
      return { files: read.files ?? estimate, sha: pull.headSha, full, live: true };
    }
    if (before.sha === pull.headSha && before.files !== null) {
      return { ...before, live: true };
    }
    return { files: estimate, sha: null, full: false, live: true };
  }
  return { files: estimate, sha: null, full: false, live: implementing };
}

/**
 * 重なりで止めている待ちの Issue を見直させるか（動かなくなった・触るファイルが替わった・待たない相手になりうる）。
 * settled: 待たない相手になりうるか（Issue なら settledTouch、会話の PR なら全部読めた）
 */
export function touchReleased(
  before: { files: readonly string[] | null; live: boolean; settled: boolean },
  after: { files: readonly string[] | null; live: boolean; settled: boolean },
): boolean {
  if (!before.live) return false;
  if (!after.live) return true;
  if (after.settled && !before.settled) return true;
  const a = before.files ?? [];
  const b = after.files ?? [];
  return a.length !== b.length || a.some((x) => !b.includes(x));
}
