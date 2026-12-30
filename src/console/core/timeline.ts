/** 「動きの記録」の、並べ方と区切り方（docs/design/console.md の「動きの記録」） */
import { FLOW } from "../../flow/core/flow.ts";
import { byCodeUnit } from "../../flow/core/order.ts";

/** 同じ時刻の記録の並び。数の大きいほうを先に出す */
export const RANK = { run: 1, merge: 2, mode: 3 } as const;
export type Kind = keyof typeof RANK;
export const KINDS: readonly Kind[] = ["run", "merge", "mode"];

export const isKind = (asked: string): asked is Kind => Object.hasOwn(RANK, asked);

/**
 * 記録の位置。時刻だけを区切りにすると、同じ時刻の記録が区切りをまたいだときに抜けるか重なるので、1 つに決まるまで並べる。
 * k1・k2 は、起動が Issue と回、マージが PR、切り替えが記録の番号
 */
export type Place = { at: number; rank: number; repository: string; k1: number; k2: number };

/** いちばん新しい記録より、さらに前 */
export const NEWEST: Place = {
  at: Number.MAX_SAFE_INTEGER,
  rank: 0,
  repository: "",
  k1: 0,
  k2: 0,
};

const PLACE = /^(\d{1,15})\.([123])\.(\d{1,15})\.(\d{1,15})\.([\w.-]+\/[\w.-]+)$/u;

/** 読めなければ null */
export function parsePlace(text: string): Place | null {
  const [, at, rank, k1, k2, repository] = PLACE.exec(text) ?? [];
  if (repository === undefined) return null;
  return { at: Number(at), rank: Number(rank), repository, k1: Number(k1), k2: Number(k2) };
}

const placeText = ({ at, rank, k1, k2, repository }: Place): string =>
  [at, rank, k1, k2, repository].join(".");

/** 新しい順。SQL の側の並び（timeline-api.ts）と同じにする */
const newerFirst = (a: Place, b: Place): number =>
  [
    b.at - a.at,
    b.rank - a.rank,
    byCodeUnit(b.repository, a.repository),
    b.k1 - a.k1,
    b.k2 - a.k2,
  ].find((difference) => difference !== 0) ?? 0;

/** 種類ごとに size より 1 件多く読んだものを混ぜ、頭の size 件と、続きの位置（無ければ null）を返す */
export function pageOf<Row extends Place>(
  rows: readonly Row[],
  size: number,
): { rows: Row[]; next: string | null } {
  const sorted = rows.toSorted(newerFirst);
  const page = sorted.slice(0, size);
  const last = page.at(-1);
  return { rows: page, next: last && sorted.length > size ? placeText(last) : null };
}

/** 終わり方の言葉。まだ終わっていなければ null。知らない終わり方（新しい版が書いたもの）は、名前のまま出す */
export function endWords(kind: string | null, outcome: string | null): string | null {
  if (kind === null) return null;
  const id = (kind === "done" ? outcome : null) ?? kind;
  return [...FLOW.ends, ...FLOW.recordEnds].find((end) => end.id === id)?.meaning ?? id;
}
