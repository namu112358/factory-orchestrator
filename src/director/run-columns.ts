/** plan_runs に後から足した列。前の版の行は、どれも NULL */
export const RUN_COLUMNS: readonly (readonly [name: string, type: string])[] = [
  // body_only: 題と本文のチェックの失敗だけを理由に頼んだ回（core/plan.ts の RunRow.bodyOnly）。NULL は印なし
  ["body_only", "INTEGER"],
  // conflict_only: 土台との衝突だけを理由に頼んだ回（1）か、ほかの理由（0）。NULL は理由が分からない
  ["conflict_only", "INTEGER"],
  // passed_since: 頼んだ後に PR が通った回（core/run-passed.ts）。NULL は印なし
  ["passed_since", "INTEGER"],
  // findings: 頼んだ時点の返信の無い指摘の ID（JSON の配列。core/plan.ts の RunRow.findings）。NULL は不明か、読まなかった
  ["findings", "TEXT"],
  // recalled: 取られる前に、人の名義の PR の作り直しで引き上げた回（core/plan.ts の RunRow.recalled）。NULL は印なし
  ["recalled", "INTEGER"],
];

/** have: table に今ある列 */
export function addColumns(
  sql: Pick<SqlStorage, "exec">,
  table: "plan_issues" | "plan_runs",
  have: readonly string[],
  columns: readonly (readonly [string, string])[],
): void {
  for (const [name, type] of columns) {
    if (!have.includes(name)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}
