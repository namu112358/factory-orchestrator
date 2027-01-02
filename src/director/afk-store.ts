import type { SqlExec } from "../d1/sql-meter.ts";
import type { OwnerStore } from "../dispatch/owner-store.ts";
import {
  type Afk,
  afkAmong,
  afkApplies,
  type AfkByLogin,
  afkByLogin,
  afkEndsAt,
  afkStartedAt,
  type AfkView,
} from "../flow/core/afk.ts";
import type { HoldSpan } from "./core/conflict-hold.ts";

/** since: 始まり（担当者が複数なら、いちばん遅いもの） */
export type AfkSpan = HoldSpan & { since: number };

type AfkStoreHost = { sql: SqlExec; db: D1Database; owners: OwnerStore };

/**
 * D1 の afk の控え。判定はトランザクションの中で D1 を待てないので、見直しの前に全部の行を読んでおく。
 * 控えるのは行で、AFK かどうかではない（控えた後に終わりの予定を過ぎても、判定の時刻で切れるように）
 */
export class AfkStore {
  private known: AfkByLogin = new Map();
  /** オーケストレーターの環境変数は読み直しで替わるので、控えずに毎回引く */
  private readonly host: () => AfkStoreHost;

  constructor(host: () => AfkStoreHost) {
    this.host = host;
  }

  private async read(): Promise<AfkByLogin | null> {
    try {
      const { results } = await this.host()
        .db.prepare("SELECT login, since, until, ended_at AS endedAt FROM afk")
        .all<Afk>();
      return afkByLogin(results);
    } catch (error) {
      console.warn("AFK の状態を読めないので、だれも AFK でないものとして扱います", error);
      return null;
    }
  }

  /** 読めなければ、前に読んだものも使わない（戻った人を AFK のまま扱わない） */
  async load(): Promise<void> {
    this.known = (await this.read()) ?? new Map();
  }

  /** その Issue に効いている AFK の始まりと、切れる予定の時刻（控えで決める）。効かなければ null。assignees を渡さなければ、台帳の担当者で決める */
  now(issue: number, now: number, assignees?: readonly string[]): AfkSpan | null {
    const owners: OwnerStore = this.host().owners;
    const all = assignees ?? owners.assignees(issue);
    if (!afkApplies(all, this.known, now)) return null;
    return { since: afkStartedAt(all, this.known), until: afkEndsAt(all, this.known) };
  }

  /** 今 AFK の人の全員（控えで決める。このリポジトリの担当者に絞らない） */
  away(now: number): AfkView[] {
    return afkAmong([...this.known.keys()], this.known, now);
  }

  /** 済んでいない Issue の担当者のうち、今 AFK の人。D1 を読めなければ null（だれもいない [] と分ける） */
  async people(now: number): Promise<AfkView[] | null> {
    const known = await this.read();
    if (known === null) return null;
    const logins = this.host()
      .sql.exec<{ login: string }>(
        `SELECT DISTINCT j.value AS login
         FROM plan_issues AS p JOIN issue_owners AS o ON o.issue = p.issue, json_each(o.assignees) AS j
         WHERE p.turn != 'done'`,
      )
      .toArray()
      .map((row) => row.login);
    return afkAmong(logins, known, now);
  }
}

/** 見直しが、控えで決めた答えを引く口 */
export const afkViews = (store: AfkStore) => ({
  afk: (...on: Parameters<AfkStore["now"]>) => store.now(...on),
  away: (now: number) => store.away(now),
});
