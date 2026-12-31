/**
 * 触るファイルの重なり。重なる仕事が動いている間は、実装に着手しない（Issue #763。軽い場所だけの重なりは除く）。分からないものは重なりに数えない
 * （止めない方に倒す）
 */

/** 着手を止めうる Issue（動いている仕事か、先の待ち）の触るファイル */
type LiveTouch = { issue: number; files: readonly string[] };

/** 会話の PR を数える上限。頭ごとの上限だけだと、毎日 push される PR が実装を止め続ける */
export const ATTENDED_HEAD_MS = 24 * 60 * 60_000;
export const ATTENDED_PULL_MS = 72 * 60 * 60_000;

/** 会話の PR を、まだ重なりに数えるか */
export function attendedCounts(
  seen: { headSeenAt: number; pullSeenAt: number },
  now: number,
): boolean {
  return now - seen.headSeenAt < ATTENDED_HEAD_MS && now - seen.pullSeenAt < ATTENDED_PULL_MS;
}

/**
 * 重なっても着手を待たせない場所。衝突が少なく、文書の食い違いは直しで戻せる（数字と理由は docs/design/director.md の
 * 「触るファイルが重なる仕事」）。空にすれば、どの重なりでも待たせる
 */
const LIGHT_PLACES: readonly string[] = ["docs/design/"];

/** `/` で終わるものはディレクトリとして、その下を全部触るとみなす */
function touches(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.endsWith("/") && b.startsWith(a)) return true;
  return b.endsWith("/") && a.startsWith(b);
}

/** 重なる 2 つの一方は、もう一方の頭と同じなので、長いほうが狭い（実際に重なる場所） */
const narrower = (a: string, b: string): string => (a.length >= b.length ? a : b);

const isLight = (path: string): boolean => LIGHT_PLACES.some((place) => path.startsWith(place));

export function overlaps(a: readonly string[], b: readonly string[]): boolean {
  return a.some((x) => b.some((y) => touches(x, y)));
}

/** 着手を待たせる重なりがあるか。軽い場所だけの重なりは数えない */
function overlapHolds(a: readonly string[], b: readonly string[]): boolean {
  return a.some((x) => b.some((y) => touches(x, y) && !isLight(narrower(x, y))));
}

/** 着手を止めている Issue の番号（小さい順）。自分の見積もりが無ければ止めない */
export function blockersOf(
  issue: number,
  mine: readonly string[] | null,
  live: readonly LiveTouch[],
): number[] {
  if (mine === null || mine.length === 0) return [];
  return live
    .filter((l) => l.issue !== issue && overlapHolds(mine, l.files))
    .map((l) => l.issue)
    .toSorted((a, b) => a - b);
}

/**
 * 待ち始めてからこれだけたった実装は、触るファイルの重なる、後から待ちに入った実装を止める。無いと、触るファイルの多い
 * 実装ほど後の実装に追い越され続ける（目安の根拠は docs/design/director.md の「触るファイルが重なる仕事」）
 */
export const EARLIER_WAIT_MS = 3 * 60 * 60_000;

/** 実装の待ちの並び。since: 待ち始めた時刻 */
type WaitPlace = { issue: number; since: number };

/**
 * 先の待ちが、後の実装を止めるか。順が (since, 番号) の一方向なので、互いに重なる待ちが並んでも待ち合いにならない。
 * urgent: 人が急がせた（priority:p0）後の実装は、先の待ちでは止めない
 */
export function goesBefore(
  earlier: WaitPlace,
  later: WaitPlace & { urgent: boolean },
  now: number,
): boolean {
  if (later.urgent || now - earlier.since < EARLIER_WAIT_MS) return false;
  return earlier.since === later.since ? earlier.issue < later.issue : earlier.since < later.since;
}

/** 台帳に覚える、見直した Issue の触るファイル。sha: PR の変更ファイルを読んだ頭の commit（見積もりなら null） */
type TouchRecord = { files: readonly string[] | null; sha: string | null; live: boolean };

/**
 * 見直した Issue の触るファイルと、動いているか。開いた PR があれば、その頭の変更ファイル（今読んだもの。読んでいなければ、
 * 同じ頭で前に読んだもの）。読めなかった・読んでいない頭なら見積もり。動いているのは、開いた PR があるか、実装の回が動いている（起動を含む）とき
 */
export function touchRecord(input: {
  pull: { headSha: string } | null;
  read: { sha: string; files: readonly string[] | null } | null;
  before: { files: readonly string[] | null; sha: string | null };
  estimate: readonly string[] | null;
  implementing: boolean;
}): TouchRecord {
  const { pull, read, before, estimate, implementing } = input;
  if (pull !== null) {
    // 読めなかった・空だったときも頭を覚える（同じ頭で読み直さない。見積もりで数える）
    if (read !== null && read.sha === pull.headSha) {
      return { files: read.files ?? estimate, sha: pull.headSha, live: true };
    }
    if (before.sha === pull.headSha && before.files !== null) {
      return { files: before.files, sha: before.sha, live: true };
    }
    return { files: estimate, sha: null, live: true };
  }
  return { files: estimate, sha: null, live: implementing };
}

/** 重なりで止めている待ちの Issue を見直させるか（動かなくなった・触るファイルが替わった） */
export function touchReleased(
  before: { files: readonly string[] | null; live: boolean },
  after: TouchRecord,
): boolean {
  if (!before.live) return false;
  if (!after.live) return true;
  const a = before.files ?? [];
  const b = after.files ?? [];
  return a.length !== b.length || a.some((x) => !b.includes(x));
}
