import type { SqlExec } from "../d1/sql-meter.ts";
import type { SnapshotRest } from "../flow/core/issue-snapshot.ts";
import { limitMs } from "../flow/core/limits.ts";
import { maskAccountName } from "./core/account-name.ts";
import {
  allAccountsResting,
  judgeAccountRest,
  restNoticeId,
  type AccountRun,
  type RestVerdict,
} from "./core/account-rest.ts";
import type { FireRequest } from "./core/dispatch.ts";
import type { OwnerAnswer } from "./core/owner.ts";
import { type AccountRest, ownerAccounts, portAccount, restingPorts } from "./core/ports.ts";
import { accountRestMsOf, portBookOf } from "./ports.ts";

/** 回を起動した口（run_ports）を残す長さ（休みの見分けは、同じアカウントの新しい回だけを見る） */
const RUN_PORTS_KEEP_MS = limitMs("run-ports-keep");

/** 休みを決めるときに読む、同じアカウントの新しい回の数 */
const RUN_PORTS_JUDGE = 10;

/**
 * `GET /state` の accountRests。owner: 既定の口は null・until: 休みが解ける見込みの時刻・
 * resting: false は、終わりを過ぎて試しているところ
 */
export type AccountRestView = {
  owner: string | null;
  account: string;
  until: number;
  resting: boolean;
};

/**
 * 影の間に、持ち主の口のアカウントがどれも休みになった、送らなかった知らせ（D1 の slack_notices に
 * kind rest・issue NULL・skipped で残す）。live のときは積まない（知らせは rest_notices から送り、結果はキューの受け手が残す）
 */
export type RestNoticeRecord = {
  kind: "rest-notice";
  id: string;
  at: number;
};

/** 休みが変わった。管理画面が読む控え（D1 の issue_snapshots）に書く。rests: 既定の口のほかの、今の休みの全部 */
export type AccountRestsRecord = { kind: "account-rests"; rests: SnapshotRest[]; at: number };

/** オーケストレーターが渡すもの。差し替えの口を引けるよう、env・enqueue などは呼ぶたびにオーケストレーターから引く */
type AccountRestHost = {
  /** オーケストレーターの数える包み */
  sql: SqlExec;
  env(): Env;
  enqueue(record: RestNoticeRecord | AccountRestsRecord): void;
  shadow(): boolean;
};

export function initAccountRestTables(sql: SqlExec): void {
  sql.exec(`
      -- 回を起動した口（Issue #308）。起動できた回ごとに 1 行。owner・account: 口の持ち主（小文字のログイン名。既定の口は ''）と
      -- アカウントの名前（account を書いていない口は NULL）・fired_at: 起動した時刻・result: claimed（取る知らせが来た）・
      -- unclaimed（取る知らせが来ないまま期限切れ）・NULL（まだ分からない）。RUN_PORTS_KEEP_MS より古い行は、足すたびに消す
      CREATE TABLE IF NOT EXISTS run_ports (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        port TEXT NOT NULL,
        owner TEXT NOT NULL,
        account TEXT,
        fired_at INTEGER NOT NULL,
        result TEXT,
        PRIMARY KEY (issue, run)
      );
      CREATE INDEX IF NOT EXISTS run_ports_account ON run_ports (owner, account, fired_at);
      -- アカウントの休み（Issue #308。core/account-rest.ts）。使用量の上限で休んだとみなしたアカウントごとに 1 行。
      -- 口ごとの起動の上限（429）の fire_ports とは、理由も解け方も違うので混ぜない。owner: 口の持ち主（既定の口は ''）・
      -- until: 休みの終わりの時刻（過ぎたら試す。試した回で取る知らせが来たら行を消す）・since: 休みにした時刻
      CREATE TABLE IF NOT EXISTS account_rests (
        owner TEXT NOT NULL,
        account TEXT NOT NULL,
        until INTEGER NOT NULL,
        since INTEGER NOT NULL,
        PRIMARY KEY (owner, account)
      );
      -- 持ち主の口のアカウントがどれも休みになった「ひと続き」と、その知らせ（Issue #326。core/account-rest.ts の allAccountsResting）。
      -- 持ち主ごとに 1 行。owner: account_rests と同じ（既定の口は ''）・since: 全部休みに入った時刻・id: 知らせの ID
      -- （restNoticeId）・queued: 知らせをキューに渡したら 1（影では送らない記録を積んで 1）。どれかの休みが解けたら行を消す
      CREATE TABLE IF NOT EXISTS rest_notices (
        owner TEXT PRIMARY KEY,
        since INTEGER NOT NULL,
        id TEXT NOT NULL,
        until INTEGER NOT NULL,
        queued INTEGER NOT NULL
      );
      -- 口の値の account は小文字にそろえて引く（accountSchema）。そろえる前に書いた行も、同じアカウントとして休み・解けるようにする
      UPDATE run_ports SET account = lower(account) WHERE account <> lower(account);
      UPDATE OR REPLACE account_rests SET account = lower(account) WHERE account <> lower(account);
    `);
}

/** 回を起動した口の持ち主（既定の口は ''）とアカウント */
export type RunAccount = { owner: string; account: string };

/** 起動した口の行（runResolved の判定の前に読む） */
type ResolvedRun = {
  owner: string;
  account: string;
  runs: AccountRun[];
  rest: { until: number } | null;
};

/**
 * アカウントの休み（表 run_ports・account_rests と、rest_notices を書く側）。
 * トランザクションは張らない（呼ぶ側のオーケストレーターの RPC の口が張る）
 */
export class AccountRestStore {
  private readonly host: AccountRestHost;

  constructor(host: AccountRestHost) {
    this.host = host;
  }

  private get sql(): SqlExec {
    return this.host.sql;
  }

  /** 休みの終わりを過ぎて、まだ解いていないものも含む */
  accountRests(): AccountRest[] {
    return this.sql
      .exec<{ owner: string; account: string; until: number }>(
        "SELECT owner, account, until FROM account_rests",
      )
      .toArray()
      .map((r) => ({ owner: r.owner === "" ? null : r.owner, account: r.account, until: r.until }));
  }

  /** 試す口のうち、休みのアカウントの口と休みの終わりの時刻 */
  restingPorts(candidates: readonly string[], now: number): Map<string, number> {
    return restingPorts(candidates, portBookOf(this.host.env()), this.accountRests(), now);
  }

  /** `GET /state` の accountRests */
  accountRestViews(now: number): AccountRestView[] {
    // resting: 休みの終わりの前（false は、終わりを過ぎて試しているところ）
    return this.sql
      .exec<{ owner: string; account: string; until: number }>(
        "SELECT owner, account, until FROM account_rests ORDER BY owner, account",
      )
      .toArray()
      .map((r) => ({
        owner: r.owner === "" ? null : r.owner,
        account: maskAccountName(r.account),
        until: r.until,
        resting: r.until > now,
      }));
  }

  /** 回を起動した口を残す（古い行は消す） */
  recordRunPort(r: FireRequest, port: string, now: number): void {
    const acc = portAccount(port, portBookOf(this.host.env()));
    this.sql.exec("DELETE FROM run_ports WHERE fired_at < ?", now - RUN_PORTS_KEEP_MS);
    this.sql.exec(
      `INSERT INTO run_ports (issue, run, port, owner, account, fired_at, result) VALUES (?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT (issue, run) DO UPDATE SET port = excluded.port, owner = excluded.owner,
         account = excluded.account, fired_at = excluded.fired_at, result = NULL`,
      r.issue,
      r.run,
      port,
      acc?.owner ?? "",
      acc?.account ?? null,
      now,
    );
  }

  /**
   * 今の回かの答え（owner。札が合わなければ null で、そのまま null を返す）に、回を起動した口のアカウントを添える。
   * 口に account を書いていない回・起動した口を残していない回は、account が null
   */
  runAccount(
    { issue, run }: { issue: number; run: number },
    owner: OwnerAnswer | null,
  ): { owner: OwnerAnswer; account: RunAccount | null } | null {
    if (owner === null) return null;
    const row = this.sql
      .exec<{ owner: string; account: string | null }>(
        "SELECT owner, account FROM run_ports WHERE issue = ? AND run = ?",
        issue,
        run,
      )
      .toArray()[0];
    const account = row?.account ?? null;
    return { owner, account: row && account !== null ? { owner: row.owner, account } : null };
  }

  /**
   * 回の結果が分かった（claimed: 取る知らせが来た・unclaimed: 取る知らせが来ないまま期限切れ）。
   * その回を起動した口のアカウントについて、休ませるか・解くかを決めて書く（src/dispatch/core/account-rest.ts）。
   * account を書いていない口で起動した回・起動した口を残していない回は、何もしない
   */
  runResolved(issue: number, run: number, result: "claimed" | "unclaimed", now: number): void {
    const resolved = this.readResolved(issue, run, result);
    if (resolved === null) return;
    const { runs, rest } = resolved;
    const verdict = judgeAccountRest({ runs, rest, restMs: accountRestMsOf(this.host.env()), now });
    this.applyVerdict(resolved, verdict, now);
  }

  private readResolved(
    issue: number,
    run: number,
    result: "claimed" | "unclaimed",
  ): ResolvedRun | null {
    const row = this.sql
      .exec<{ owner: string; account: string | null }>(
        "SELECT owner, account FROM run_ports WHERE issue = ? AND run = ?",
        issue,
        run,
      )
      .toArray()[0];
    if (row === undefined) return null;
    this.sql.exec(
      "UPDATE run_ports SET result = ? WHERE issue = ? AND run = ?",
      result,
      issue,
      run,
    );
    if (row.account === null) return null;
    const runs: AccountRun[] = this.sql
      .exec<{ fired_at: number; result: string | null }>(
        `SELECT fired_at, result FROM run_ports WHERE owner = ? AND account = ?
         ORDER BY fired_at DESC LIMIT ?`,
        row.owner,
        row.account,
        RUN_PORTS_JUDGE,
      )
      .toArray()
      .map((r) => ({
        firedAt: r.fired_at,
        result: r.result === "claimed" || r.result === "unclaimed" ? r.result : "pending",
      }));
    const rest =
      this.sql
        .exec<{ until: number }>(
          "SELECT until FROM account_rests WHERE owner = ? AND account = ?",
          row.owner,
          row.account,
        )
        .toArray()[0] ?? null;
    return { owner: row.owner, account: row.account, runs, rest };
  }

  private applyVerdict(row: ResolvedRun, verdict: RestVerdict, now: number): void {
    if (verdict.kind === "lift") {
      this.sql.exec(
        "DELETE FROM account_rests WHERE owner = ? AND account = ?",
        row.owner,
        row.account,
      );
    } else if (verdict.kind === "rest") {
      this.sql.exec(
        `INSERT INTO account_rests (owner, account, until, since) VALUES (?, ?, ?, ?)
         ON CONFLICT (owner, account) DO UPDATE SET until = excluded.until, since = excluded.since`,
        row.owner,
        row.account,
        verdict.until,
        now,
      );
    }
    if (verdict.kind === "keep") return;
    this.noteRestSpell(row.owner, now);
    this.publish(now);
  }

  /** 今の休みを、管理画面が読む控えに書く */
  publish(now: number): void {
    const book = portBookOf(this.host.env());
    const rests = this.accountRests().flatMap(({ owner, account, until }) =>
      owner === null
        ? []
        : [{ owner, account, until, inUse: ownerAccounts(owner, book).includes(account) }],
    );
    this.host.enqueue({ kind: "account-rests", rests, at: now });
  }

  /**
   * 人が、休みの終わりを待たずに試させる。休みでなければ、何も変えずに false。
   * 行を消すと、直す前に起動した回の期限切れを続いた失敗と数えて、また休む。終わりを今にすれば、今より後に起動した回だけで決まる
   */
  resume(owner: string, account: string, now: number): boolean {
    const resumed = this.sql
      .exec(
        "UPDATE account_rests SET until = ? WHERE owner = ? AND account = ? AND until > ? RETURNING 1",
        now,
        owner,
        account,
        now,
      )
      .toArray();
    if (resumed.length === 0) return false;
    this.publish(now);
    return true;
  }

  /**
   * 休ませた・休みを解いた後に、持ち主の「全部休み」のひと続きを書き直す。
   * 全部休みに入ったばかりなら行を作り（知らせは src/slack/human-entries.ts の sendPending が渡す。影なら送らない記録を積む）、
   * 全部休みでなくなった（どれかの休みが解けた）なら行を消す。休みが延びただけなら何もしない（2 回めを出さない）
   */
  private noteRestSpell(owner: string, now: number): void {
    const resting = new Set(
      this.sql
        .exec<{ account: string }>("SELECT account FROM account_rests WHERE owner = ?", owner)
        .toArray()
        .map((r) => r.account),
    );
    const all = allAccountsResting(
      ownerAccounts(owner === "" ? null : owner, portBookOf(this.host.env())),
      resting,
    );
    if (!all) {
      this.sql.exec("DELETE FROM rest_notices WHERE owner = ?", owner);
      return;
    }
    if (this.sql.exec("SELECT 1 FROM rest_notices WHERE owner = ?", owner).toArray().length > 0)
      return;
    const until = this.sql
      .exec<{ until: number }>(
        "SELECT MIN(until) AS until FROM account_rests WHERE owner = ?",
        owner,
      )
      .one().until;
    const id = restNoticeId(owner === "" ? null : owner, now);
    const shadow = this.host.shadow();
    this.sql.exec(
      "INSERT INTO rest_notices (owner, since, id, until, queued) VALUES (?, ?, ?, ?, ?)",
      owner,
      now,
      id,
      until,
      shadow ? 1 : 0,
    );
    if (shadow) this.host.enqueue({ kind: "rest-notice", id, at: now });
  }

  /** まだキューに渡していない休みの知らせ（送るのは src/slack/human-entries.ts） */
  unsentRestNotices(): { owner: string; id: string; until: number }[] {
    return this.sql
      .exec<{ owner: string; id: string; until: number }>(
        "SELECT owner, id, until FROM rest_notices WHERE queued = 0 ORDER BY since",
      )
      .toArray();
  }

  /** 渡している間に解けて入り直した（id が替わった）行には付かない */
  markRestNoticeQueued(owner: string, id: string): void {
    this.sql.exec("UPDATE rest_notices SET queued = 1 WHERE owner = ? AND id = ?", owner, id);
  }

  hasUnsentRestNotice(): boolean {
    return (
      this.sql.exec("SELECT 1 FROM rest_notices WHERE queued = 0 LIMIT 1").toArray().length > 0
    );
  }
}
