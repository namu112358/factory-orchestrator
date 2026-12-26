import type { SqlExec } from "../d1/sql-meter.ts";
import type { RunStatus } from "../github/reader.ts";
import {
  mergeMark,
  type CatchUpCause,
  type CatchUpMark,
  type DeliveryReadFailure,
} from "./core/catch-up.ts";
import { countDroppedDeliveries } from "./deliveries.ts";
import { readSweep, type ReconcileEnv } from "./sweep.ts";

/**
 * 書けない状態から戻ったときの追いつき（`GET /state` の `catchUp`）。pending: まだ使っていない印。
 * last.dropped: since 以降に失敗した Webhook の配達の数（読めなければ null）・last.complete: since まで読み切ったか
 */
export type CatchUpView = {
  pending: CatchUpMark | null;
  last: {
    cause: CatchUpCause;
    since: number;
    recoveredAt: number;
    ranAt: number;
    swept: number;
    sweepStatus: RunStatus;
    sweepDetail: string | null;
    dropped: number | null;
    complete: boolean;
    unreadable: DeliveryReadFailure | null;
  } | null;
};

/** オーケストレーターが渡すもの。差し替えの口を引けるよう、env・githubFetch などは呼ぶたびにオーケストレーターから引く */
export type CatchUpHost = {
  /** オーケストレーターの数える包み（catch_up_last） */
  sql: SqlExec;
  /** 数えに入れない本物の SQLite（catch_up。数えの書き出しの関門の中からも読み書きする） */
  real: SqlExec;
  env(): Env;
  now(): number;
  githubFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  /** オーケストレーターの SQLite のトランザクション */
  transaction<T>(fn: () => T): T;
  /** 毎時の突き合わせと同じ積み方で見直しに積む（積んだ数） */
  sweep(issues: readonly number[], now: number): number;
};

export function initCatchUpTables(sql: SqlExec): void {
  sql.exec(`
      -- 追いつき待ちの印（Issue #327。1 行だけ）。書けない状態（D1 に書けない・書く量の絞り）から戻ったときに立て、印がある
      -- 最初のアラームで開いている Issue を全部見直しに積んで消す。cause: d1・throttle・since: 書けなくなった時刻・at: 戻った時刻
      CREATE TABLE IF NOT EXISTS catch_up (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cause TEXT NOT NULL,
        since INTEGER NOT NULL,
        at INTEGER NOT NULL
      );
      -- 最後の追いつきの結果（Issue #327。1 行だけ。GET /state の catchUp.last）。dropped: since 以降に失敗した Webhook の配達の
      -- 数（読めなければ NULL）・complete: since まで読み切ったら 1・unreadable: 配達の一覧を読めなかった理由
      CREATE TABLE IF NOT EXISTS catch_up_last (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cause TEXT NOT NULL,
        since INTEGER NOT NULL,
        recovered_at INTEGER NOT NULL,
        ran_at INTEGER NOT NULL,
        swept INTEGER NOT NULL,
        sweep_status TEXT NOT NULL,
        sweep_detail TEXT,
        dropped INTEGER,
        complete INTEGER NOT NULL,
        unreadable TEXT
      );
    `);
}

/** 書けない状態から戻ったときの追いつき（表 catch_up・catch_up_last） */
export class CatchUpStore {
  private readonly host: CatchUpHost;
  /** catch_up の表の写し（undefined は、まだ読んでいない） */
  private pending: CatchUpMark | null | undefined = undefined;
  /** 追いつきの読み直しをしている間（同じ印で 2 回読まない） */
  private running = false;

  constructor(host: CatchUpHost) {
    this.host = host;
  }

  status(): CatchUpView {
    const row = this.host.sql
      .exec<{
        cause: CatchUpCause;
        since: number;
        recovered_at: number;
        ran_at: number;
        swept: number;
        sweep_status: RunStatus;
        sweep_detail: string | null;
        dropped: number | null;
        complete: number;
        unreadable: DeliveryReadFailure | null;
      }>("SELECT * FROM catch_up_last WHERE id = 1")
      .toArray()[0];
    return {
      pending: this.mark(),
      last:
        row === undefined
          ? null
          : {
              cause: row.cause,
              since: row.since,
              recoveredAt: row.recovered_at,
              ranAt: row.ran_at,
              swept: row.swept,
              sweepStatus: row.sweep_status,
              sweepDetail: row.sweep_detail,
              dropped: row.dropped,
              complete: row.complete === 1,
              unreadable: row.unreadable,
            },
    };
  }

  /** 追いつき待ちの印（catch_up の表。最初の 1 回だけ読む。数えに入れない本物の SQLite で読み書きする） */
  mark(): CatchUpMark | null {
    if (this.pending === undefined) {
      const row = this.host.real
        .exec<CatchUpMark>("SELECT cause, since, at FROM catch_up WHERE id = 1")
        .toArray()[0];
      this.pending = row ? { cause: row.cause, since: row.since, at: row.at } : null;
    }
    return this.pending;
  }

  /**
   * 書けない状態から戻ったので、追いつき待ちの印を立てる。使う前の印があれば重ねる（core/catch-up.ts の mergeMark）。
   * 印は永続させ、オーケストレーターが作り直されても、印がある最初のアラームで 1 回だけ使う
   */
  raise(mark: CatchUpMark): void {
    const next = mergeMark(this.mark(), mark);
    try {
      this.host.real.exec(
        "INSERT OR REPLACE INTO catch_up (id, cause, since, at) VALUES (1, ?, ?, ?)",
        next.cause,
        next.since,
        next.at,
      );
    } catch (error) {
      console.error("追いつき待ちの印を書けませんでした", error);
      return;
    }
    this.pending = next;
    console.log("書けない状態から戻ったので、開いている Issue を読み直します", next);
  }

  /**
   * 追いつき待ちの印があれば、毎時の突き合わせと同じ読み方（sweep.ts の readSweep）で開いている Issue と網の Issue を読み、
   * 同じ積み方（オーケストレーターの planSweep）で見直しに積み、印を下ろす。同じ回に、書けなくなった時刻以降に失敗した Webhook の
   * 配達を数えて残す。一覧・配達を読めなくても、台帳と網の Issue は積み、印は下ろす（何度も読み直さない）。
   * 読んでいる間に新しい戻りで印が重なったら、その印は残す（次のアラームで使う）
   */
  async run(): Promise<void> {
    const mark = this.mark();
    if (mark === null || this.running) return;
    this.running = true;
    try {
      const env = this.host.env() as unknown as ReconcileEnv;
      const fetcher: typeof fetch = (input, init) => this.host.githubFetch(input, init);
      const read = await readSweep(env, fetcher, this.host.now());
      const deliveries = await countDroppedDeliveries(env, fetcher, mark.since);
      const now = this.host.now();
      const swept = this.host.transaction(() => {
        const n = this.host.sweep(read.sweep, now);
        this.host.sql.exec(
          `INSERT OR REPLACE INTO catch_up_last (id, cause, since, recovered_at, ran_at, swept,
             sweep_status, sweep_detail, dropped, complete, unreadable)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          mark.cause,
          mark.since,
          mark.at,
          now,
          n,
          read.status,
          read.detail,
          deliveries.failed,
          deliveries.complete ? 1 : 0,
          deliveries.reason,
        );
        this.host.real.exec("DELETE FROM catch_up WHERE id = 1 AND at = ?", mark.at);
        return n;
      });
      const current = this.pending;
      if (current !== undefined && current !== null && current.at === mark.at) {
        this.pending = null;
      }
      console.log("書けない状態から戻った後の読み直しを終えました", {
        cause: mark.cause,
        swept,
        sweepStatus: read.status,
        dropped: deliveries.failed,
        unreadable: deliveries.reason,
      });
    } finally {
      this.running = false;
    }
  }
}
