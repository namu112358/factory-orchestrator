import type { Observed } from "../../github/core/observe.ts";

/**
 * 毎時の突き合わせで、前の見直しから変わっていない Issue を読み飛ばすかの判定（docs/design/director.md の「毎時の突き合わせ」）。
 * 迷うものは読み飛ばさない（読み飛ばすと、次に気付くきっかけが無い）
 */

/**
 * 見直しの後に、台帳に控える印。Issue の一覧に変化が出ないものを持つ Issue は控えない（null。毎時の見直しを続ける）:
 * 開いた PR がある・人の PR に止められている・書いた人に権限が無い・聞けないので拾わない（権限は、後から付いても Issue に出ない）。閉じた Issue と、読めなかった見直しも控えない
 * picks: 自動で拾いうる Issue か
 */
export function stampToKeep(
  seen: Pick<Observed, "open" | "pull" | "linkedPull" | "authorTrust"> | null,
  stamp: string | null,
  picks: boolean,
): string | null {
  if (seen === null || !seen.open) return null;
  if (picks && seen.authorTrust !== "trusted") return null;
  if (seen.pull?.state === "open" || (seen.linkedPull ?? null) !== null) return null;
  return stamp;
}

/** 突き合わせで見たもの。basis: Worker の版と設定。pulls: 台帳が開いていると知らなかった PR */
type SweepView = { basis: string; pulls: readonly number[] };

/** 前の突き合わせで見たもの。fullAt: 最後に、比べずに全部を見直した時刻 */
export type SweepSeen = SweepView & { fullAt: number };

/** 全部を読み直す間隔。毎時の起動が数分早まっても次の毎時へずれないように、1 日より 30 分短くする */
const FULL_SWEEP_MS = 23.5 * 3_600_000;

/**
 * Issue を比べずに全部見直すか。版か設定が替わると、GitHub が同じでも答えが変わりうる。台帳の知らない PR が新しく現れたら、開いた
 * Webhook が届いていないが、一覧の行からは、どの Issue の PR かが分からない。1 日 1 回は、思い付いていない見落としを拾うため
 */
function sweepsAll(before: SweepSeen, view: SweepView, now: number): boolean {
  if (before.basis !== view.basis || now - before.fullAt >= FULL_SWEEP_MS) return true;
  return view.pulls.some((pr) => !before.pulls.includes(pr));
}

/** 次の突き合わせのために控えるもの。fullAt が now なら、この回は全部を見直す */
export function nextSeen(before: SweepSeen | null, view: SweepView, now: number): SweepSeen {
  const fullAt = before === null || sweepsAll(before, view, now) ? now : before.fullAt;
  return { ...view, fullAt };
}

/**
 * 台帳に残る、一覧に出ない続き。running: 終わっていない回・unsettled: 書き終えていないラベルか担当者・unasked: 書き手の権限を
 * 聞けていない答え・touchLive: 触るファイルの重なりで、動いている側に数えている・pulled: 台帳でこの Issue に結ばれた PR が、一覧に
 * 開いている（印を控えた後に開き直された。閉じた・開き直したの Webhook が両方落ちると、台帳の知らない PR にはならない）
 */
export type SweepRow = {
  issue: number;
  stamp: string;
  nextAt: number | null;
  running: boolean;
  unsettled: boolean;
  unasked: boolean;
  touchLive: boolean;
  pulled: boolean;
};

/** 期限を過ぎたのに見直していなければ、目覚ましを取りこぼしている */
const quiet = (r: SweepRow, now: number): boolean => {
  const pending = [r.running, r.unsettled, r.unasked, r.touchLive, r.pulled].includes(true);
  return !pending && (r.nextAt === null || r.nextAt > now);
};

/** 読み飛ばす Issue。一覧に無い Issue（閉じた・移された）と網の Issue は入らない */
export function unchangedIssues(
  rows: readonly SweepRow[],
  list: {
    stamps: readonly (readonly [issue: number, stamp: string | null])[];
    net: readonly number[];
  },
  now: number,
): Set<number> {
  const stamps = new Map(list.stamps);
  const net = new Set(list.net);
  const same = rows.filter(
    (r) => !net.has(r.issue) && stamps.get(r.issue) === r.stamp && quiet(r, now),
  );
  return new Set(same.map((r) => r.issue));
}
