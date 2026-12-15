import type { StatusLabel } from "./types.ts";

const MINUTE_MS = 60_000;

/** 関門を通ってから、Routine が回を取るまでの期限 */
export const START_DEADLINE_MS = 15 * MINUTE_MS;

/** AI の番の期限。知らせ（生存）が届くたびに、届いた時刻からこの長さに延ばす */
export const AI_DEADLINE_MS = 180 * MINUTE_MS;

/** 外の番（PR のレビュー・CI を待つ）の期限 */
export const OUTSIDE_DEADLINE_MS = 30 * MINUTE_MS;

/** Pullfrog の指摘（P0・P1）が直されないまま、status:needs-human を写すまでの長さ */
export const FIX_DEADLINE_MS = 30 * MINUTE_MS;

/** AI の番と外の番を合わせた Issue の数の上限 */
export const WIP_LIMIT = 3;

/** この回数だけ期限切れが続いたら、人の番にする（着手しない期限切れ・着手した後に黙った期限切れを、それぞれ数える） */
export const MAX_EXPIRED = 2;

/**
 * 指揮が写す status:* のラベル（GitHub の今の番を表すもの）。写すときは、付ける 1 つのほかを、すべて外す。
 * 写しは「この Issue の status:* はこれ 1 つ」という形なので、新しい写しだけを書けば足り、古い写しは捨ててよい
 * （元の PoC の手順書の「止まるとき」で外す status:ready・status:in-progress を含む）。
 */
export const STATUS_LABELS: readonly StatusLabel[] = [
  "status:ready",
  "status:in-progress",
  "status:blocked-question",
  "status:needs-human",
];

/**
 * 起動を待つ長さの上限。起動の上限（429）や 5xx で /fire を遅らせている回は、着手の期限で出し直さずに待つが、
 * 最初に起動を試みてからこの長さを過ぎたら、起動をあきらめて人の番にする
 */
export const MAX_FIRE_WAIT_MS = 60 * MINUTE_MS;

/**
 * 人が付けるラベル。これが付いた Issue は、指揮が「整える仕事（refine）」から進める（Issue を開いたときに付いていても、後から付けても）。
 * 外すと、まだ整えに着手していなければ人の番に戻す。指揮はこのラベルを写さない（付けるのも外すのも人）
 */
export const REFINE_LABEL = "refine:auto";

/** CI のチェックの名前（.github/workflows/ci.yml のジョブ）。これらが失敗したときだけ、外の番から AI の番に戻す */
export const CI_CHECK_NAMES: readonly string[] = ["check"];
