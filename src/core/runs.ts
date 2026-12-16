/**
 * 回（Issue の 1 回の仕事）の終わり方（D1 の runs.end_kind。Issue #96）。
 * done: /done を受けた・expired: 期限切れ・fire-failed: 起動をあきらめた・superseded: 人が止めた（plan の stopped）
 */
export type RunEndKind = "done" | "expired" | "fire-failed" | "superseded";

/**
 * D1 の誤りが、マイグレーション 0019（migrations/0019_runs.sql）を当てる前の表に、新しい列・表で書こうとしたものか。
 * Worker を先に配り、マイグレーションを後で当てる間（短い間）だけ起きる。受け口は、回の列を round にして書き直す（src/run-column.ts）。
 */
export function beforeRunsMigration(message: string): boolean {
  return /no column named run\b|no such column: run\b|no such table: (?:main\.)?(?:runs|sessions)\b/.test(
    message,
  );
}
