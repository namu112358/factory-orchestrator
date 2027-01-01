import type { RunRow } from "./core/plan.ts";

/** plan_runs の、積む相手（core/plan.ts の RunRow.below・stackLinked）の列。前の版の行は NULL（積む相手なし） */
export type StackColumns = {
  below_issue: number | null;
  below_pr: number | null;
  below_branch: string | null;
  /** つながれば 1、つなげなければ 0。積む相手が無い・下の層がマージ済み・影なら NULL */
  stack_linked: number | null;
};

const COLUMNS = {
  below_issue: "INTEGER",
  below_pr: "INTEGER",
  below_branch: "TEXT",
  stack_linked: "INTEGER",
} as const satisfies Record<keyof StackColumns, string>;

/** have: plan_runs に今ある列 */
export function addStackColumns(sql: Pick<SqlStorage, "exec">, have: readonly string[]): void {
  for (const [name, type] of Object.entries(COLUMNS)) {
    if (!have.includes(name)) sql.exec(`ALTER TABLE plan_runs ADD COLUMN ${name} ${type}`);
  }
}

export function stackOf(r: StackColumns): Pick<RunRow, "below" | "stackLinked"> {
  const { below_issue: issue, below_pr: pr, below_branch: branch, stack_linked: linked } = r;
  return {
    ...(issue === null || pr === null || branch === null ? {} : { below: { issue, pr, branch } }),
    ...(linked === null ? {} : { stackLinked: linked === 1 }),
  };
}

/** 列の値（below_issue・below_pr・below_branch・stack_linked の順） */
export const stackValues = ({ below, stackLinked }: RunRow): (number | string | null)[] => [
  below?.issue ?? null,
  below?.pr ?? null,
  below?.branch ?? null,
  stackLinked === undefined ? null : Number(stackLinked),
];
