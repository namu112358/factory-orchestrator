import { AUTO_APPROVER, type AutoReason, type SplitPlan } from "../flow/core/split.ts";
import { repositoryOf } from "../repository/repository.ts";

/** 作っている間の印の長さ。落ちても、これが過ぎれば流し直せる */
const SPLIT_LEASE_MS = 5 * 60_000;

export type SplitRow = {
  plan_id: string;
  run: number;
  plan: string;
  parent: number | null;
  comment_id: number | null;
  author: string | null;
  proposed_at: number;
  /** 自動で分ける案なら、出したときから AUTO_APPROVER が入る（作り始めたかは approved_at で見る） */
  approved_by: string | null;
  /** 自動で分ける理由。列を足す前の案は null（どれも scope） */
  auto_reason: AutoReason | null;
  approved_at: number | null;
  finished_at: number | null;
  /** 管理画面で認めた記録のコメント */
  approval_comment_id: number | null;
};

export type SplitChildRow = {
  key: string;
  child: number;
  child_id: number;
  linked_at: number | null;
};

/** 分割の案と、作った子の台帳（D1 の issue_splits・issue_split_children）。1 つの Issue の分だけを扱う */
export class SplitStore {
  private readonly db: D1Database;
  private readonly repository: string;
  private readonly issue: number;

  constructor(env: Env, issue: number) {
    this.db = env.DB;
    this.repository = repositoryOf(env);
    this.issue = issue;
  }

  private run(sql: string, ...params: unknown[]): Promise<D1Result> {
    return this.db
      .prepare(sql)
      .bind(this.repository, this.issue, ...params)
      .run();
  }

  /** この Issue は、もう分けた（認められた）か、分けてできた子か */
  async alreadySplit(): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT 1 AS found FROM issue_splits
         WHERE repository = ?1 AND issue = ?2 AND approved_at IS NOT NULL
         UNION ALL
         SELECT 1 FROM issue_split_children WHERE repository = ?1 AND child = ?2 LIMIT 1`,
      )
      .bind(this.repository, this.issue)
      .first();
    return row !== null;
  }

  async propose(
    o: { id: string; run: number; plan: SplitPlan; parent: number | null; auto: AutoReason | null },
    now: number,
  ): Promise<void> {
    await this.run(
      `INSERT INTO issue_splits (repository, issue, plan_id, run, plan, parent, proposed_at, approved_by, auto_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      o.id,
      o.run,
      JSON.stringify(o.plan),
      o.parent,
      now,
      o.auto === null ? null : AUTO_APPROVER,
      o.auto,
    );
  }

  async commented(id: string, commentId: number, author: string | null): Promise<void> {
    await this.run(
      `UPDATE issue_splits SET comment_id = ?4, author = ?5
       WHERE repository = ?1 AND issue = ?2 AND plan_id = ?3`,
      id,
      commentId,
      author,
    );
  }

  /** 記録の番号と、そこに書いた人を一緒に残す。分けて残すと、間で落ちたとき、次に認めた人が、記録と違うまま認めた人になる */
  async approvalCommented(id: string, commentId: number, login: string, now: number) {
    await this.run(
      `UPDATE issue_splits SET approval_comment_id = ?4,
         approved_by = CASE WHEN approved_at IS NULL THEN ?5 ELSE approved_by END,
         approved_at = coalesce(approved_at, ?6)
       WHERE repository = ?1 AND issue = ?2 AND plan_id = ?3`,
      id,
      commentId,
      login,
      now,
    );
  }

  /** いちばん新しい案（認められるのは、これだけ） */
  latest(): Promise<SplitRow | null> {
    return this.db
      .prepare(
        `SELECT plan_id, run, plan, parent, comment_id, author, proposed_at, approved_by, auto_reason, approved_at, finished_at,
           approval_comment_id
         FROM issue_splits WHERE repository = ? AND issue = ? ORDER BY run DESC, proposed_at DESC, rowid DESC LIMIT 1`,
      )
      .bind(this.repository, this.issue)
      .first<SplitRow>();
  }

  /** 作る手を取る。ほかの受け手が作っている間は false */
  async lease(id: string, now: number): Promise<boolean> {
    const taken = await this.run(
      `UPDATE issue_splits SET lease_until = ?4
       WHERE repository = ?1 AND issue = ?2 AND plan_id = ?3 AND lease_until <= ?5
         AND finished_at IS NULL`,
      id,
      now + SPLIT_LEASE_MS,
      now,
    );
    return taken.meta.changes > 0;
  }

  async release(id: string): Promise<void> {
    await this.run(
      "UPDATE issue_splits SET lease_until = 0 WHERE repository = ? AND issue = ? AND plan_id = ?",
      id,
    );
  }

  async approve(id: string, login: string, now: number): Promise<void> {
    await this.run(
      `UPDATE issue_splits SET approved_by = ?4, approved_at = ?5
       WHERE repository = ?1 AND issue = ?2 AND plan_id = ?3 AND approved_at IS NULL`,
      id,
      login,
      now,
    );
  }

  async finish(id: string, now: number): Promise<void> {
    await this.run(
      `UPDATE issue_splits SET finished_at = ?4
       WHERE repository = ?1 AND issue = ?2 AND plan_id = ?3`,
      id,
      now,
    );
  }

  async children(id: string): Promise<Map<string, SplitChildRow>> {
    const { results } = await this.db
      .prepare(
        `SELECT key, child, child_id, linked_at FROM issue_split_children
         WHERE repository = ? AND issue = ? AND plan_id = ?`,
      )
      .bind(this.repository, this.issue, id)
      .all<SplitChildRow>();
    return new Map(results.map((row) => [row.key, row]));
  }

  /** この Issue の下に、分割で作った子（この Issue を分けたものと、この Epic の子を分けたもの） */
  async childrenUnder(): Promise<Set<number>> {
    const { results } = await this.db
      .prepare(
        `SELECT c.child FROM issue_split_children c
         JOIN issue_splits s USING (repository, issue, plan_id)
         WHERE s.repository = ?1 AND coalesce(s.parent, s.issue) = ?2`,
      )
      .bind(this.repository, this.issue)
      .all<{ child: number }>();
    return new Set(results.map((row) => row.child));
  }

  /** この Issue が分割でできた子なら、元の Issue と、分割を認めた人（自動で分けたなら AUTO_APPROVER） */
  origin(): Promise<{ issue: number; approved_by: string | null } | null> {
    return this.db
      .prepare(
        `SELECT c.issue, s.approved_by FROM issue_split_children c
         JOIN issue_splits s USING (repository, issue, plan_id)
         WHERE c.repository = ? AND c.child = ? LIMIT 1`,
      )
      .bind(this.repository, this.issue)
      .first();
  }

  async addChild(id: string, key: string, made: { number: number; id: number }): Promise<void> {
    await this.run(
      `INSERT INTO issue_split_children (repository, issue, plan_id, key, child, child_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      key,
      made.number,
      made.id,
    );
  }

  async linked(id: string, key: string, now: number): Promise<void> {
    await this.run(
      `UPDATE issue_split_children SET linked_at = ?5
       WHERE repository = ?1 AND issue = ?2 AND plan_id = ?3 AND key = ?4`,
      id,
      key,
      now,
    );
  }
}
