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

/** この回数だけ期限切れが続いたら、人の番にする */
export const MAX_EXPIRED = 2;

/** 止まるときに外すラベル（元の PoC の手順書 https://github.com/namu112358/poc-software-factory-20261112/blob/main/.claude/routines/README.md の「止まるとき」） */
export const STOP_REMOVE_LABELS: readonly StatusLabel[] = ["status:ready", "status:in-progress"];

/** CI のチェックの名前（.github/workflows/ci.yml のジョブ）。これらが失敗したときだけ、外の番から AI の番に戻す */
export const CI_CHECK_NAMES: readonly string[] = ["check"];
