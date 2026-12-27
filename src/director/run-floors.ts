import type { SqlExec } from "../d1/sql-meter.ts";

const READY_KEY = "runFloors.ready";

/** オーケストレーターが回の番号を振った跡の残る表（issues は前の決まりの台帳で、無いオーケストレーターもある） */
const HISTORY = ["fires", "claims", "plan_issues", "issues"];

/**
 * 空から始まるオーケストレーターが、D1 の runs にある回の番号より上から数えるための控え。
 * Worker を寄せた・別のアカウントへ D1 ごと移したときは、オーケストレーターの台帳は移らず D1 の記録だけが残るので、
 * 控えが無いと新しい回が前の回と (repository, issue, run) で重なる。
 * 跡のあるオーケストレーターは自分の台帳が D1 の回を超えているので、読まない
 */
export class RunFloors {
  /** D1 を読めるまで true。この間に台帳を作ると番号が重なるので、オーケストレーターは見直さない */
  blocked = false;

  private readonly ctx: DurableObjectState;

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS run_floors (issue INTEGER PRIMARY KEY, run INTEGER NOT NULL)",
    );
  }

  private hasHistory(): boolean {
    const { sql } = this.ctx.storage;
    const tables = new Set(
      sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((row) => row.name),
    );
    return HISTORY.filter((table) => tables.has(table)).some(
      (table) => sql.exec(`SELECT 1 FROM ${table} LIMIT 1`).toArray().length > 0,
    );
  }

  async load(db: D1Database, repository: string): Promise<void> {
    const { storage } = this.ctx;
    if (storage.kv.get<boolean>(READY_KEY) === true) return;
    if (this.hasHistory()) {
      storage.kv.put(READY_KEY, true);
      return;
    }
    this.blocked = true;
    let rows: { issue: number; run: number }[];
    try {
      const read = await db
        .prepare("SELECT issue, MAX(run) AS run FROM runs WHERE repository = ? GROUP BY issue")
        .bind(repository)
        .all<{ issue: number; run: number }>();
      rows = read.results;
    } catch (error) {
      console.warn(
        "D1 の回の番号を読めないので、オーケストレーターは見直しを待ちます",
        repository,
        error,
      );
      return;
    }
    storage.transactionSync(() => {
      for (const row of rows) {
        storage.sql.exec(
          "INSERT OR REPLACE INTO run_floors (issue, run) VALUES (?, ?)",
          row.issue,
          row.run,
        );
      }
      storage.kv.put(READY_KEY, true);
    });
    this.blocked = false;
  }

  /**
   * その Issue で、前に使った回の番号のいちばん大きいもの（無ければ 0）。台帳を作るとき、起動する回をこれより上にする
   * （取った記録 claims の (issue, run) と D1 の runs の (repository, issue, run) で重ならない）。
   * 数えるのは、起動の依頼（fires）・取った記録（claims）・D1 の控えと、前の決まりの台帳の表 issues の回（影の間の起動の依頼や、
   * キューで失われた依頼の回は fires に無く、issues にだけある）
   */
  floor(sql: SqlExec, issue: number): number {
    if (this.blocked) throw new Error("D1 の回の番号を読めていないので、台帳を作れません");
    const legacy =
      sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'issues'",
        )
        .one().n > 0;
    return (
      sql
        .exec<{ n: number | null }>(
          `SELECT MAX(run) AS n FROM (SELECT run FROM fires WHERE issue = ?
           UNION ALL SELECT run FROM claims WHERE issue = ?
           UNION ALL SELECT run FROM run_floors WHERE issue = ?
           ${legacy ? "UNION ALL SELECT run FROM issues WHERE issue = ?" : ""})`,
          ...(legacy ? [issue, issue, issue, issue] : [issue, issue, issue]),
        )
        .one().n ?? 0
    );
  }
}
