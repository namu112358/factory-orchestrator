import * as v from "valibot";

import { jstMinute } from "../../flow/core/jst-day.ts";
import {
  finiteNumber,
  intAtLeast,
  nonEmptyText,
  positiveInt,
  record,
} from "../../flow/core/schema.ts";
import { formatAge } from "./mrkdwn.ts";

const count = intAtLeast(0);
/** valid・doubtful・unknown: 結論ごとの数・links: 疑わしいもののスレッド（文は持たない） */
const SideSchema = record({
  valid: count,
  doubtful: count,
  unknown: count,
  links: v.array(record({ pr: positiveInt, url: nonEmptyText() })),
});

/**
 * 第三者役の判定を見直した、1 週分の結果。from・until: 判定した週の始まりと終わり・closed: 閉じた判定・open: 閉じなかった判定・
 * undecided: 結論を出せなかった数（割合に入れない）・late: そのうち、期限までに終わらなかった数・
 * medianMs: 指摘を見つけてから、第三者役が判定するまでの時間の中央値
 */
export const ThreadReviewNoticeSchema = record({
  kind: v.literal("thread-review"),
  id: nonEmptyText(),
  from: finiteNumber,
  until: finiteNumber,
  closed: SideSchema,
  open: SideSchema,
  undecided: count,
  late: count,
  medianMs: v.nullable(finiteNumber),
});

export type ThreadReviewNotice = v.InferOutput<typeof ThreadReviewNoticeSchema>;
export type ReviewSide = v.InferOutput<typeof SideSchema>;

export const concludedCount = ({ valid, doubtful, unknown }: ReviewSide): number =>
  valid + doubtful + unknown;

function sideText(name: string, side: ReviewSide): string {
  const all = concludedCount(side);
  if (all === 0) return `• ${name}: 見直した 0 件`;
  const share = Math.round((side.valid / all) * 100);
  return `• ${name}: 見直した ${all} 件・妥当 ${share}%（${side.valid} 件）・疑わしい ${side.doubtful} 件・判断できない ${side.unknown} 件`;
}

function linksText(name: string, { links }: ReviewSide): string[] {
  if (links.length === 0) return [];
  const shown = links.map(({ pr, url }) => `<${url}|#${pr}>`);
  return [`疑わしい${name}: ${shown.join("・")}`];
}

const day = (at: number): string => jstMinute(at).slice(0, 10);

export function threadReviewText(notice: ThreadReviewNotice, repository: string): string {
  const { from, until, closed, open, undecided, late, medianMs } = notice;
  const lateText = late === 0 ? "" : `（うち ${late} 件は、期限までに結論が出なかった）`;
  return [
    `📋 ${repository} のレビューのスレッドの判定を、別の AI が見直しました（${day(from)}〜${day(until - 1)} の判定）`,
    sideText("閉じた判定", closed),
    sideText("閉じなかった判定", open),
    `• 判定できなかった: ${undecided} 件${lateText}`,
    ...(medianMs === null
      ? []
      : [`• 第三者役の判定にかかった時間の中央値: ${formatAge(medianMs)}`]),
    ...linksText("閉じた判定", closed),
    ...linksText("閉じなかった判定", open),
  ].join("\n");
}
