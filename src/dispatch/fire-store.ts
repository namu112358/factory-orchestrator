import type { SqlExec } from "../d1/sql-meter.ts";
import type { Job } from "../flow/core/types.ts";
import type { AccountRestStore, AccountRestView } from "./account-rest-store.ts";
import { allRestingUntil } from "./core/account-rest.ts";
import type { FireRequest } from "./core/dispatch.ts";
import {
  fireAccountViews,
  fireHoldUntil,
  firePortViews,
  type FireWork,
  orderByRoom,
  type FireAccountView,
  type FireCalls,
  type FirePortView,
  type PortUsed,
} from "./core/fire-budget.ts";
import { portOrderFor } from "./core/owner-port-orders.ts";
import {
  candidatePorts,
  type FireWait,
  fireWaitOf,
  type LimitedPortView,
  portKindOf,
  portSpent,
} from "./core/ports.ts";
import type { HandoffStore } from "./handoff-store.ts";
import type { OwnerStore } from "./owner-store.ts";
import {
  fireBudgetOf,
  firePortOrderOf,
  ownerPortOrdersIn,
  portAccountsOf,
  portBookOf,
} from "./ports.ts";

/** 起動の手が空いた時間。この間に同じ依頼が来たら、後で受け直す（同じ依頼で `/fire` を 2 回呼ばない） */
export const FIRE_LEASE_MS = 2 * 60_000;

export type FireRecord = {
  kind: "fire";
  issue: number;
  run: number;
  job: Job;
  status: "fired" | "failed";
  sessionId: string | null;
  failures: number;
  at: number;
  /** 起動したときの、/fire を呼んだ時刻（D1 の runs.fired_at。無い古い記録は at） */
  firedAt?: number;
  /** false: 起動の失敗の数を runs に書かない（あきらめたが、その回をもう待っていなかった。無ければ書く） */
  countFailures?: boolean;
};

export type FireAttemptRecord = {
  /**
   * `/fire` を 1 回呼んだ（やり直しも 1 回ずつ）。呼ぶ前に result を null で書き、結果を受けたら同じ id の行に書く。
   * 結果が届かなかった（受け手が落ちた）試みは、null のまま残る。
   * at は、呼ぶ前は始めてよいと決めた時刻、結果を受けたら受け手が /fire を呼んだ時刻（D1 の called_at を書き直す。
   * runs.fired_at と queries/rebuild-runs.sql の fired_at が同じ値になるように）
   */
  kind: "fire-attempt";
  id: string;
  issue: number;
  run: number;
  job: Job;
  result: "fired" | "rate-limited" | "error" | "fatal" | "dropped-shadow" | null;
  httpStatus: number | null;
  retryAfterSeconds: number | null;
  sessionId: string | null;
  at: number;
  /** 呼んだ起動の口の名前（無い古い記録・口が決まらなかった試みは無い） */
  port?: string | null;
  /** 呼ばずに決めた結果の理由（no-routine: 回の持ち主の口も既定の口も無い） */
  detail?: "no-routine";
  /**
   * 答えの上限に関わるヘッダー（許可リストに合ったものの JSON）・残りの回数・上限が戻る時刻（ミリ秒）。
   * 応答を受けなかった試み・無い古い記録は無い（D1 は NULL）
   */
  rateLimitHeaders?: string | null;
  rateLimitRemaining?: number | null;
  rateLimitResetAt?: number | null;
};

/** 待ちを外した起動の依頼を、キューに送り直す。回の行も「すること」の記録も、初めの依頼のときのまま変えない */
export type FireAgainRecord = { kind: "fire-again"; request: FireRequest; at: number };

export type FireRow = {
  status: "pending" | "fired" | "failed";
  lease_until: number | null;
  failures: number;
  started_at: number | null;
  updated_at: number;
};

/** 起動の依頼を終わりの形にする値。countFailures の既定は true */
type FireEnd = {
  request: FireRequest;
  status: "fired" | "failed";
  failures: number;
  now: number;
  sessionId: string | null;
  sessionUrl: string | null;
  firedAt?: number;
  countFailures?: boolean;
};

/** 待つ間に印を持ったままにする値（fires の行の lease_until・failures・rate_limited・wait_port） */
type FireDelay = {
  until: number;
  failures: number;
  now: number;
  rateLimited: boolean;
  waitPort: string | null;
};

/** `GET /state` の上限（429）の待ち */
export type FireLimits = {
  ports: LimitedPortView[];
  waits: { issue: number; run: number; wait: FireWait }[];
  accountRests: AccountRestView[];
};

/** オーケストレーターが渡すもの。差し替えの口を引けるよう、env・enqueue などは呼ぶたびにオーケストレーターから引く */
type FireStoreHost = {
  /** オーケストレーターの数える包み */
  sql: SqlExec;
  env(): Env;
  enqueue(record: FireRecord | FireAttemptRecord): void;
  /** 台帳でその回の起動を「起動の失敗」で終える。まだ待っていたら true */
  fireGaveUp(request: FireRequest, now: number): boolean;
  owners(): OwnerStore;
  accountRest(): AccountRestStore;
};

export function initFiresTable(sql: SqlExec): void {
  sql.exec(`
      CREATE TABLE IF NOT EXISTS fires (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        job TEXT NOT NULL,
        status TEXT NOT NULL,
        lease_until INTEGER,
        failures INTEGER NOT NULL,
        session_id TEXT,
        session_url TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (issue, run, job)
      );
    `);
}

// 前からある fires に、列を足す（行は壊さない）。
// fires.started_at: 最初に起動を試みた時刻（無い行は、次に起動を始めるときに埋める。それまでは updated_at で数える）
export function addFireColumns(
  addColumn: (table: string, column: string, type: string) => void,
): void {
  addColumn("fires", "started_at", "INTEGER");
  // fires.rate_limited: 上限（429）で起動を待たせている印（1: 待たせている。0・NULL: 起動中の借り・待っていない）。
  // lease_until は起動中の借りにも使うので、この印で見分ける。wait_port: 待たせた口の名前（1 つに決まらなければ NULL）
  addColumn("fires", "rate_limited", "INTEGER");
  addColumn("fires", "wait_port", "TEXT");
}

export function initFirePortTables(sql: SqlExec): void {
  sql.exec(`
      -- 起動の口ごとの上限（Issue #125）。口（core/ports.ts の口の名前）が 429 を返したら、limited_until まで、その口の起動を
      -- 待たせる（ほかの口の起動は止めない）
      CREATE TABLE IF NOT EXISTS fire_ports (
        port TEXT PRIMARY KEY,
        limited_until INTEGER NOT NULL
      );
      -- 起動の依頼ごと・口ごとの失敗（Issue #128）。failures: その口で続いた 5xx・通信の失敗の数・spent: その口をこの依頼で
      -- 使い切った（やり直しても無駄な答え・続く 5xx。1 なら次の口に移る）。依頼が終わったら（起動した・あきらめた・
      -- その回をもう待っていない）消す
      CREATE TABLE IF NOT EXISTS fire_port_tries (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        job TEXT NOT NULL,
        port TEXT NOT NULL,
        failures INTEGER NOT NULL,
        spent INTEGER NOT NULL,
        PRIMARY KEY (issue, run, job, port)
      );
      -- 起動の口を呼んだ時刻（Issue #238）。口ごとに、数える時間の幅（FIRE_LIMIT_WINDOW_MINUTES）の中で呼んだ回数を数え、
      -- 残りが少なければリファインメントと実装を待たせる（core/fire-budget.ts）。幅の外へ出た行は、呼ぶたびに消す
      CREATE TABLE IF NOT EXISTS fire_calls (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        port TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      -- 口を最後に使った順（FIRE_PORT_ORDER の rotate。Issue #1928）。fire_calls と違い、時間の幅を過ぎても残す。
      -- 仕事の種類（core/ports.ts の portKindOf）ごとに口 1 つにつき 1 行で、使うたびに新しい番号（seq）に置き換える。
      -- 時刻でなく番号なのは、同じミリ秒の起動でも順を決めるため
      CREATE TABLE IF NOT EXISTS fire_port_used (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        port TEXT NOT NULL,
        kind TEXT NOT NULL,
        UNIQUE (port, kind)
      );
    `);
}

/**
 * 起動の枠（表 fires・fire_ports・fire_port_tries・fire_calls・fire_port_used）。
 * トランザクションは張らない（呼ぶ側のオーケストレーターの RPC の口が張る）
 */
export class FireStore {
  private readonly host: FireStoreHost;

  constructor(host: FireStoreHost) {
    this.host = host;
  }

  private get sql(): SqlExec {
    return this.host.sql;
  }

  /**
   * 起動の依頼を、まだ終わっていない形（pending）で持ち、until まで別の受け手に起動させない（同じ依頼で `/fire` を 2 回呼ばない）。
   * 最初に起動を試みた時刻（started_at）は、前からあればそのまま。
   * wait: 上限（429）で待たせるとき、待たせた口（上限の印を立てる）。null なら起動中の借りか、待たない（印を下ろす）
   */
  holdFire(
    r: FireRequest,
    until: number,
    now: number,
    wait: { port: string | null } | null = null,
  ): void {
    this.sql.exec(
      `INSERT INTO fires (issue, run, job, status, lease_until, failures, updated_at, started_at, rate_limited, wait_port)
       VALUES (?, ?, ?, 'pending', ?, 0, ?, ?, ?, ?)
       ON CONFLICT (issue, run, job) DO UPDATE SET
         lease_until = excluded.lease_until, updated_at = excluded.updated_at,
         started_at = COALESCE(fires.started_at, excluded.started_at),
         rate_limited = excluded.rate_limited, wait_port = excluded.wait_port`,
      r.issue,
      r.run,
      r.job,
      until,
      now,
      now,
      wait === null ? 0 : 1,
      wait?.port ?? null,
    );
  }

  /** 起動の上限で待っている口と、待つ終わりの時刻（過ぎた覚えは消す） */
  limitedPorts(now: number): Map<string, number> {
    this.sql.exec("DELETE FROM fire_ports WHERE limited_until <= ?", now);
    const rows = this.sql
      .exec<{ port: string; limited_until: number }>("SELECT port, limited_until FROM fire_ports")
      .toArray();
    return new Map(rows.map((r) => [r.port, r.limited_until]));
  }

  /** 依頼の口ごとの失敗を消す（起動した・あきらめた・その回をもう待っていないとき） */
  clearPortTries(r: FireRequest): void {
    this.sql.exec(
      "DELETE FROM fire_port_tries WHERE issue = ? AND run = ? AND job = ?",
      r.issue,
      r.run,
      r.job,
    );
  }

  spentPorts(r: FireRequest): Set<string> {
    return this.failedPorts(r, true);
  }

  /** この依頼で失敗した口のうち、使い切ったもの（spent）か、まだやり直すもの */
  private failedPorts(r: FireRequest, spent: boolean): Set<string> {
    const rows = this.sql
      .exec<{ port: string }>(
        "SELECT port FROM fire_port_tries WHERE issue = ? AND run = ? AND job = ? AND spent = ?",
        r.issue,
        r.run,
        r.job,
        spent ? 1 : 0,
      )
      .toArray();
    return new Set(rows.map((row) => row.port));
  }

  /**
   * 口が失敗を返した（5xx・通信の失敗・やり直しても無駄な答え）。その口で続いた失敗を数え、使い切ったら覚える。
   * 返すのは、その口で続いた失敗の数
   */
  failPort(r: FireRequest, port: string, retryable: boolean): number {
    const prev =
      this.sql
        .exec<{ failures: number }>(
          "SELECT failures FROM fire_port_tries WHERE issue = ? AND run = ? AND job = ? AND port = ?",
          r.issue,
          r.run,
          r.job,
          port,
        )
        .toArray()[0]?.failures ?? 0;
    const failures = prev + 1;
    this.sql.exec(
      `INSERT INTO fire_port_tries (issue, run, job, port, failures, spent) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (issue, run, job, port) DO UPDATE SET failures = excluded.failures, spent = excluded.spent`,
      r.issue,
      r.run,
      r.job,
      port,
      failures,
      portSpent(retryable, failures) ? 1 : 0,
    );
    return failures;
  }

  /** 口ごとの、数える時間の幅の中で呼んだ時刻（古い順） */
  private fireCalls(now: number): FireCalls {
    const since = now - fireBudgetOf(this.host.env()).windowMs;
    const calls = new Map<string, number[]>();
    for (const row of this.sql
      .exec<{ port: string; at: number }>(
        "SELECT port, at FROM fire_calls WHERE at > ? ORDER BY at, seq",
        since,
      )
      .toArray()) {
      calls.set(row.port, [...(calls.get(row.port) ?? []), row.at]);
    }
    return calls;
  }

  /**
   * 口を呼んだことを数える（幅の外へ出た行は消す）。最後に使った順は、選び方によらず書く（rotate に切り替えた直後から、
   * 直前の使われ方で回るように）
   */
  countCall(port: string, job: Job, now: number): void {
    this.sql.exec(
      "DELETE FROM fire_calls WHERE at <= ?",
      now - fireBudgetOf(this.host.env()).windowMs,
    );
    this.sql.exec("INSERT INTO fire_calls (port, at) VALUES (?, ?)", port, now);
    this.sql.exec(
      "INSERT OR REPLACE INTO fire_port_used (port, kind) VALUES (?, ?)",
      port,
      portKindOf(job),
    );
  }

  private portUsed(job: Job): PortUsed {
    const rows = this.sql
      .exec<{ port: string; seq: number }>(
        "SELECT port, seq FROM fire_port_used WHERE kind = ?",
        portKindOf(job),
      )
      .toArray();
    return new Map(rows.map((row) => [row.port, row.seq]));
  }

  /**
   * 試す口の並びを、口の選び方（その人が選んだもの。無ければ FIRE_PORT_ORDER）で並べ直す（既定は、その仕事を呼べる口が先・残りが少ない口は後ろ。
   * 残りはアカウントの残りも含める）
   */
  byRoom(candidates: readonly string[], request: FireRequest, now: number): string[] {
    return orderByRoom(candidates, { job: request.job }, now, {
      calls: this.fireCalls(now),
      budget: fireBudgetOf(this.host.env()),
      accounts: portAccountsOf(this.host.env()),
      order: portOrderFor(
        candidates,
        ownerPortOrdersIn(this.host.env()),
        firePortOrderOf(this.host.env()),
      ),
      limited: this.limitedPorts(now),
      used: this.portUsed(request.job),
      retrying: this.failedPorts(request, false),
    });
  }

  /**
   * 見直しが起動を決める前に聞く: 今の持ち主のその仕事の口が、どれも残りが少ない（429 の待ちの中を含む）なら、
   * 空くいちばん早い時刻（待たせる）。担当者を付け替えている間は、だれの口かが決まらないので、その期限。待たせないなら null
   * （src/dispatch/core/fire-budget.ts）
   */
  fireHold(issue: number, work: FireWork, now: number): number | null {
    const owners = this.host.owners();
    const handoffs: HandoffStore = owners.handoffs;
    const handoff = handoffs.until(issue, now);
    if (handoff !== null) return handoff;
    const candidates = candidatePorts(
      owners.currentOwner(issue),
      work.job,
      portBookOf(this.host.env()),
    );
    // どのアカウントも休みなら、いちばん早く休みが解ける時刻まで待たせる（人待ちにしない）。
    // 回数の絞りには、休みの口を待っている口として渡す
    const resting = this.host.accountRest().restingPorts(candidates, now);
    const blocked = new Map(this.limitedPorts(now));
    for (const [port, until] of resting) blocked.set(port, Math.max(blocked.get(port) ?? 0, until));
    return (
      fireHoldUntil(candidates, work, now, {
        calls: this.fireCalls(now),
        budget: fireBudgetOf(this.host.env()),
        limited: blocked,
        accounts: portAccountsOf(this.host.env()),
      }) ?? allRestingUntil(candidates, resting)
    );
  }

  /** 口ごとの、この時間の幅に呼んだ回数と、待たせている仕事（`GET /state`。待たせる判断はアカウントの残りも含める） */
  firePorts(now: number): FirePortView[] {
    return firePortViews(
      this.fireCalls(now),
      fireBudgetOf(this.host.env()),
      now,
      portAccountsOf(this.host.env()),
    );
  }

  /** アカウントごとの、この時間の幅に呼んだ回数・残り・待たせている仕事（`GET /state` の fireAccounts） */
  fireAccounts(now: number): FireAccountView[] {
    return fireAccountViews(
      this.fireCalls(now),
      fireBudgetOf(this.host.env()),
      now,
      portAccountsOf(this.host.env()),
    );
  }

  /**
   * 上限（429）の待ち（`GET /state`）。読むだけで書かない（過ぎた覚えを消す limitedPorts とは別）。
   * ports: 過ぎた口は出さない
   */
  fireLimits(now: number): FireLimits {
    const ports = this.sql
      .exec<{ port: string; limited_until: number }>(
        "SELECT port, limited_until FROM fire_ports WHERE limited_until > ? ORDER BY port",
        now,
      )
      .toArray()
      .map((r) => ({ port: r.port, limitedUntil: r.limited_until }));
    const waits = this.sql
      .exec<{ issue: number; run: number; lease_until: number | null; wait_port: string | null }>(
        `SELECT issue, run, lease_until, wait_port FROM fires
           WHERE status = 'pending' AND rate_limited = 1 AND lease_until > ?
           ORDER BY issue, run`,
        now,
      )
      .toArray()
      .flatMap((r) => {
        const wait = fireWaitOf(
          { rateLimited: true, leaseUntil: r.lease_until, port: r.wait_port },
          now,
        );
        return wait === null ? [] : [{ issue: r.issue, run: r.run, wait }];
      });
    const accountRests = this.host.accountRest().accountRestViews(now);
    return { ports, waits, accountRests };
  }

  /** 上限（429）か休みで、until まで待たせている依頼 */
  waitingFires(now: number): { request: FireRequest; until: number }[] {
    return this.sql
      .exec<{ issue: number; run: number; job: Job; until: number }>(
        `SELECT issue, run, job, lease_until AS until FROM fires
         WHERE status = 'pending' AND rate_limited = 1 AND lease_until > ? ORDER BY issue, run`,
        now,
      )
      .toArray()
      .map(({ until, ...request }) => ({ request, until }));
  }

  /** 待ちだけを外す（最初に試みた時刻と失敗の数は残す） */
  releaseFire(r: FireRequest): void {
    this.sql.exec(
      `UPDATE fires SET lease_until = NULL, rate_limited = 0, wait_port = NULL
       WHERE issue = ? AND run = ? AND job = ?`,
      r.issue,
      r.run,
      r.job,
    );
  }

  /** 口が起動の上限（429）を返した。until まで、その口の起動を待たせる（前の覚えより短くしない） */
  limitPort(port: string, until: number): void {
    this.sql.exec(
      `INSERT INTO fire_ports (port, limited_until) VALUES (?, ?)
       ON CONFLICT (port) DO UPDATE SET limited_until = MAX(fire_ports.limited_until, excluded.limited_until)`,
      port,
      until,
    );
  }

  /** 口で起動できた */
  firedOnPort(port: string, now: number): void {
    // 過ぎた覚えだけを消す（同じ口を同時に呼んだ別の依頼が、先に 429 で付けた覚えを消さない）
    this.sql.exec("DELETE FROM fire_ports WHERE port = ? AND limited_until <= ?", port, now);
  }

  /** 遅らせる間は印を持ったままにする（待つ間に同じ依頼の 2 通めが届いても、/fire を呼ばずに後へ回す） */
  delayFire(r: FireRequest, d: FireDelay): void {
    this.sql.exec(
      `UPDATE fires SET lease_until = ?, failures = ?, updated_at = ?, rate_limited = ?, wait_port = ?
         WHERE issue = ? AND run = ? AND job = ?`,
      d.until,
      d.failures,
      d.now,
      d.rateLimited ? 1 : 0,
      d.waitPort,
      r.issue,
      r.run,
      r.job,
    );
  }

  loadFire(r: FireRequest): FireRow | null {
    const rows = this.sql
      .exec<FireRow>(
        `SELECT status, lease_until, failures, started_at, updated_at FROM fires
         WHERE issue = ? AND run = ? AND job = ?`,
        r.issue,
        r.run,
        r.job,
      )
      .toArray();
    return rows[0] ?? null;
  }

  /**
   * 起動をあきらめる（依頼を failed にする）。台帳でその回の起動をまだ待っていれば「起動の失敗」で終え、見直す（人待ちは plan が
   * 決める）。もう待っていなかった回には、起動の失敗の数を書かない（queries/rebuild-runs.sql と同じ）
   */
  giveUpFire(request: FireRequest, failures: number, now: number): void {
    const ended = this.host.fireGaveUp(request, now);
    this.updateFire({
      request,
      status: "failed",
      failures,
      now,
      sessionId: null,
      sessionUrl: null,
      countFailures: ended,
    });
  }

  /** 起動の依頼を終わりの形（起動した・あきらめた）にし、D1 に書く記録を積む */
  updateFire(end: FireEnd): void {
    const { request: r, status, failures, now, sessionId, sessionUrl, firedAt } = end;
    const countFailures = end.countFailures ?? true;
    // 終わった依頼の口ごとの失敗は、もう要らない
    this.clearPortTries(r);
    this.sql.exec(
      `UPDATE fires SET status = ?, lease_until = NULL, rate_limited = 0, wait_port = NULL, failures = ?,
         session_id = ?, session_url = ?, updated_at = ? WHERE issue = ? AND run = ? AND job = ?`,
      status,
      failures,
      sessionId,
      sessionUrl,
      now,
      r.issue,
      r.run,
      r.job,
    );
    this.host.enqueue({
      kind: "fire",
      ...r,
      status,
      sessionId,
      failures,
      at: now,
      ...(firedAt === undefined ? {} : { firedAt }),
      ...(countFailures ? {} : { countFailures }),
    });
  }

  /**
   * 影のときに届いた起動の依頼を、呼ばずに捨てたことを残す（live の間に積まれ、影へ戻した後に届いた依頼）。
   * 依頼の状態は変えない（live に戻した後は、期限切れの出し直しが新しい回で頼み直す）。
   */
  dropFire(request: FireRequest, now: number): void {
    this.host.enqueue({
      kind: "fire-attempt",
      id: crypto.randomUUID(),
      ...request,
      result: "dropped-shadow",
      httpStatus: null,
      retryAfterSeconds: null,
      sessionId: null,
      at: now,
    });
  }
}
