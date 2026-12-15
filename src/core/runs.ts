import type { Turn } from "./types.ts";

/**
 * 回（Issue の 1 回の仕事）の終わり方（D1 の runs.end_kind。Issue #96）。
 * done: /done を受けた・expired: 期限切れ・fire-failed: 起動をあきらめた・superseded: 人の操作などで、回が先へ進んだ
 */
export type RunEndKind = "done" | "expired" | "fire-failed" | "superseded";

/** 番の移りで終わった回（run は移る前の回）。/done で終わった回は、/done の記録で書くので、ここには出ない */
export type RunEnd = { run: number; kind: Exclude<RunEndKind, "done"> };

type TurnRun = { turn: Turn; run: number };

/**
 * 番の移りで、移る前の回が終わったか。終わったなら、その回と終わり方を返す（queries/rebuild-runs.sql の 5.b と同じ決め方）。
 * - 移る前の番が AI の番か外の番で、回が 1 以上のときだけ（待ちの番・人の番には、動いている回が無い）。
 * - 回の番号が変わった（期限切れの出し直し・直しの起動）か、人の番・待ちの番・終わりの番に移ったときに終わる。
 *   AI の番から外の番に移るだけ（PR ができた）では終わらない（/done は、その後で届く）。
 * - 終わり方は reason で決める: expire は expired・fire-failed と fire-timeout は fire-failed・ほかは superseded。
 * - /done を受けた移り（reason が done: で始まる）は、/done の記録が終わりを書くので、null。
 * 回の終わりは先に書いたものを残す（D1 の runs は、もう終わっていれば書き直さない）ので、終わった回の後の移りで返しても変わらない。
 */
export function runEnd(before: TurnRun, after: TurnRun, reason: string): RunEnd | null {
  if (before.run <= 0 || (before.turn !== "ai" && before.turn !== "outside")) return null;
  const left = after.turn === "human" || after.turn === "waiting" || after.turn === "done";
  if (after.run === before.run && !left) return null;
  if (reason.startsWith("done:")) return null;
  if (reason === "expire") return { run: before.run, kind: "expired" };
  if (reason === "fire-failed" || reason === "fire-timeout") {
    return { run: before.run, kind: "fire-failed" };
  }
  return { run: before.run, kind: "superseded" };
}

/**
 * D1 の誤りが、マイグレーション 0019（migrations/0019_runs.sql）を当てる前の表に、新しい列・表で書こうとしたものか。
 * Worker を先に配り、マイグレーションを後で当てる間（短い間）だけ起きる。受け口は、回の列を round にして書き直す（src/run-column.ts）。
 */
export function beforeRunsMigration(message: string): boolean {
  return /no column named run\b|no such column: run\b|no such table: (?:main\.)?(?:runs|sessions)\b/.test(
    message,
  );
}
