/** 人の名義の PR を作り直す途中の行（判定は core/remake.ts。理由は docs/design/director.md の「人の名義の PR を作り直す途中」） */
import { knownClosed } from "../github/pull-ledger.ts";
import {
  concerns,
  holdsApproval,
  type JudgedPull,
  movedTo,
  type Remake,
  type RemakeMove,
  type RemakeSource,
  underway,
  UNDERWAY_SQL,
} from "./core/remake.ts";
import { parseList, type PlanSql } from "./plan-store.ts";

/** 終えた行も消さない（閉じた PR は開き直せるので、承認を待たせ続ける） */
export function initRemakeTable(sql: PlanSql): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS remakes (
      pr INTEGER PRIMARY KEY, branch TEXT NOT NULL, base TEXT NOT NULL, sha TEXT NOT NULL,
      issues TEXT NOT NULL, stage TEXT NOT NULL, new_pr INTEGER, rev INTEGER NOT NULL,
      started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS remakes_rev ON remakes (rev);
    CREATE INDEX IF NOT EXISTS remakes_underway ON remakes (pr)
      WHERE ${UNDERWAY_SQL};
  `);
}

type RemakeRow = Omit<Remake, "issues" | "newPr"> & { issues: string; new_pr: number | null };

const remakeOf = ({ new_pr, issues, ...row }: RemakeRow): Remake => ({
  ...row,
  issues: parseList<number>(issues) ?? [],
  newPr: new_pr,
});

/** 見直しの合図の口（src/director/plan.ts の PlanEngine） */
type Planner = {
  signal(issue: number, cause: string, urgent: boolean, now: number): void;
  wakeNow(cause: string, now: number): void;
};

/** トランザクションは張らない（呼ぶ側の RPC の口が張る） */
export class RemakeStore {
  private readonly sql: PlanSql;
  private readonly planner: Planner;
  private readonly recall: (issue: number, now: number) => void;

  /** sql は、オーケストレーターの数える包み。recall: まだ取られていない回を引き上げる（src/director/plan-recall.ts） */
  constructor(sql: PlanSql, planner: Planner, recall: RemakeStore["recall"]) {
    this.sql = sql;
    this.planner = planner;
    this.recall = recall;
  }

  private rows(where: string, ...bindings: unknown[]): Remake[] {
    return this.sql
      .exec<RemakeRow>(
        `SELECT pr, branch, base, sha, issues, stage, new_pr, rev FROM remakes WHERE ${where}`,
        ...bindings,
      )
      .toArray()
      .map(remakeOf);
  }

  private find(pr: number): Remake | null {
    return this.rows("pr = ?", pr)[0] ?? null;
  }

  /** いちばん新しい更新の番号 */
  private latest(): number {
    const last = "SELECT COALESCE(MAX(rev), 0) AS rev FROM remakes";
    return this.sql.exec<{ rev: number }>(last).one().rev;
  }

  /** 途中の行。古い順 */
  underway(): Remake[] {
    return this.rows(`${UNDERWAY_SQL} ORDER BY pr`);
  }

  /** この PR を承認なしで通してはいけない行の、元の PR の番号。無ければ null */
  holding(pull: JudgedPull): number | null {
    const closed = (pr: number) => knownClosed(this.sql, pr);
    return (
      this.rows("TRUE ORDER BY pr").find((row) => holdsApproval(row, pull, closed))?.pr ?? null
    );
  }

  /** 見直しを読み始める前の印（表の更新の番号）。この Issue を指す途中の行があれば null で、見直さない */
  mark(issue: number): number | null {
    return concerns(this.underway(), issue) ? null : this.latest();
  }

  /** 印の後に、この Issue を指す行が書かれたか（途中になった・途中だったのが終わった） */
  movedSince(issue: number, mark: number): boolean {
    return concerns(this.rows("rev > ?", mark), issue);
  }

  /** 行を書き、指す Issue のまだ取られていない回を引き上げる。同じ元の PR の行がもうあれば（終えた行も）、それを返す */
  begin(source: RemakeSource, now: number): Remake {
    const found = this.find(source.pr);
    if (found !== null) return found;
    const issues = [...new Set(source.issues)];
    const row: Remake = {
      ...source,
      issues,
      stage: "closing",
      newPr: null,
      rev: this.latest() + 1,
    };
    this.sql.exec(
      `INSERT INTO remakes (pr, branch, base, sha, issues, stage, rev, started_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.pr,
      row.branch,
      row.base,
      row.sha,
      JSON.stringify(issues),
      row.stage,
      row.rev,
      now,
      now,
    );
    for (const issue of issues) this.recall(issue, now);
    // 引き上げた回の枠に待ちを入れる。引き上げる回が無くても要る: 空いた枠に入るはずだった待ちが、この行で見直されなくなると、後ろの待ちを起こすものが無くなる
    this.planner.wakeNow("remake", now);
    return row;
  }

  /** 段階を進める。終えたら、指す Issue をすぐ見直しに積む。行が無いか、進めない段階なら null */
  move(pr: number, to: RemakeMove, now: number): Remake | null {
    const before = this.find(pr);
    const after = before && movedTo(before, to);
    if (after === null) return null;
    const row = { ...after, rev: this.latest() + 1 };
    this.sql.exec(
      "UPDATE remakes SET stage = ?, new_pr = ?, rev = ?, updated_at = ? WHERE pr = ?",
      row.stage,
      row.newPr,
      row.rev,
      now,
      pr,
    );
    if (!underway(row))
      for (const issue of row.issues) this.planner.signal(issue, "remade", true, now);
    return row;
  }
}
