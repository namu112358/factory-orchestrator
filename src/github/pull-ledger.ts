import {
  revisionOf,
  revisionRun,
  type CheckFact,
  type CurrentRun,
  type PrFact,
  type PullFact,
  type ReviewFact,
  type RunDone,
} from "./core/pulls.ts";
import type { AttendedReach } from "./core/touches.ts";

/** PR の今の姿（D1 の pull_requests。updated_at が新しいときだけ書き直す） */
export type PullRecord = { kind: "pull"; fact: PullFact };

/** PR の版（D1 の pr_revisions。差分の大きさは、分かったときに埋める） */
export type RevisionRecord = {
  kind: "revision";
  pr: number;
  sha: string;
  seq: number;
  issue: number | null;
  run: number | null;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  firstSeenAt: number;
};

/** 終わったチェック（D1 の check_results。足すだけ） */
export type CheckRecord = { kind: "check"; fact: CheckFact };

/** 出したレビュー（D1 の reviews。足すだけ） */
export type ReviewRecord = { kind: "review"; fact: ReviewFact };

type RevisionRow = { seq: number; issue: number | null; run: number | null; first_seen_at: number };

/**
 * オーケストレーターが渡すもの。差し替えの口を引けるよう、enqueue などは呼ぶたびにオーケストレーターから引く。
 * github は d1 を読まない（向きの表）ので、sql の型（d1 の SqlExec と同じ形）はここに書く
 */
type PullLedgerHost = {
  /** オーケストレーターの数える包み */
  sql: Pick<SqlStorage, "exec">;
  enqueue(record: PullRecord | RevisionRecord | CheckRecord | ReviewRecord): void;
  /** 台帳のその Issue のいちばん新しい回（無ければ null） */
  currentRun(issue: number): CurrentRun | null;
  /** その Issue のいちばん新しい、終わりを受けた回 */
  lastDone(issue: number): RunDone | null;
};

// PR ごとの台帳（Issue #79）。issue: ブランチから引いた Issue（引けなければ NULL）・head_sha: 頭の commit・
// open: 開いているか（1・0）・at: 書き直しに使った出来事の updated_at（古い出来事では書き直さない）
// pull_revisions: オーケストレーターが見た PR の版（D1 の pr_revisions の seq・run・最初に見た時刻を、ここで 1 度だけ決める）
// pull_ready_heads: Issue に結ばれない PR が、一度 Ready になった頭の commit。人が draft に戻しても、同じ頭をまた自動で Ready に
// しない。出来事は順が入れ替わって届くので、時刻を比べて書き直さず、足すだけにする
export function initPullTables(sql: Pick<SqlStorage, "exec">): void {
  sql.exec(`
      CREATE TABLE IF NOT EXISTS pulls (
        pr INTEGER PRIMARY KEY,
        issue INTEGER,
        head_sha TEXT,
        open INTEGER NOT NULL,
        at INTEGER
      );
      CREATE TABLE IF NOT EXISTS pull_revisions (
        pr INTEGER NOT NULL,
        sha TEXT NOT NULL,
        seq INTEGER NOT NULL,
        issue INTEGER,
        run INTEGER,
        first_seen_at INTEGER NOT NULL,
        PRIMARY KEY (pr, sha)
      );
      CREATE TABLE IF NOT EXISTS pull_ready_heads (
        pr INTEGER NOT NULL,
        sha TEXT NOT NULL,
        PRIMARY KEY (pr, sha)
      );
      CREATE INDEX IF NOT EXISTS pulls_head ON pulls (head_sha);
    `);
}

// pulls.head_ref: 直しの回の /claim に、今ある PR のブランチを返す（無い行は NULL）
// pulls.author: PR を作ったアカウント（会話で進めた PR を選ぶ。無い行は NULL で、読んだときに確かめる）
// pulls.draft: draft か（1・0。無い行は NULL）
// pulls.touch: 会話で進めた PR の変更ファイル（JSON の配列。読めなければ NULL）・touch_sha: それを読んだ頭の commit（読めなくても
// 覚え、同じ頭では読み直さない）
// pulls.touch_full_sha: 変更ファイルを全部読めた頭の commit（touch_sha と同じときだけ、touch が全部。真偽で持つと、この列を知らない版に
// 戻して読んだ後に、古い印を今の頭のものと読む。無い行は NULL で、全部ではない）・touch_last: 今の頭を読めなかったときの、前の頭で
// 読めた一覧（touch に残すと、AFK の効かない Issue まで待つ）
// pulls.base_ref: 向き先のブランチ（直しの回の /claim に返す。無い行は NULL）・base_at: それがいつの姿か（出来事の updated_at か、
// 見直しの読み始め）。見直しは at を進めないので、後から届いた古い出来事を見分けるのに、at と別に持つ
// pulls.afk_since: 持ち主が離れている間（AFK）に Approve だけを待っていた印（その AFK の始まり。無ければ NULL）。D1 の afk は次の
// AFK で上書きされ、読めないこともあるので、戻った後に入れる順を決める PR を、ここに残す（src/director/core/conflict-hold.ts）
export function addPullColumns(
  addColumn: (table: string, column: string, type: string) => void,
): void {
  addColumn("pulls", "head_ref", "TEXT");
  addColumn("pulls", "author", "TEXT");
  addColumn("pulls", "draft", "INTEGER");
  addColumn("pulls", "touch", "TEXT");
  addColumn("pulls", "touch_sha", "TEXT");
  addColumn("pulls", "touch_full_sha", "TEXT");
  addColumn("pulls", "touch_last", "TEXT");
  addColumn("pulls", "base_ref", "TEXT");
  addColumn("pulls", "base_at", "INTEGER");
  addColumn("pulls", "afk_since", "INTEGER");
}

/** 印のある PR だけを読む所が、見直しのたびに表の全部を読まないための部分索引 */
export const indexAwaiting = (sql: Pick<SqlStorage, "exec">): unknown =>
  sql.exec(
    "CREATE INDEX IF NOT EXISTS pulls_awaiting ON pulls (afk_since) WHERE afk_since IS NOT NULL",
  );

/** その Issue の PR か、この番号の会話で進めた PR に、AFK の間に Approve だけを待っていた印があるか */
export const hasAwaitMark = (sql: Pick<SqlStorage, "exec">, target: number): boolean =>
  sql
    .exec("SELECT 1 FROM pulls WHERE afk_since IS NOT NULL AND COALESCE(issue, pr) = ?", target)
    .toArray().length > 0;

/** 閉じた（マージも）と知っている PR か。知らない PR は false */
export const knownClosed = (sql: Pick<SqlStorage, "exec">, pr: number): boolean =>
  sql.exec("SELECT 1 FROM pulls WHERE pr = ? AND open = 0", pr).toArray().length > 0;

/** 事実に向き先があり、覚えた向き先より古くない */
const NEWER_BASE = `excluded.base_ref IS NOT NULL
               AND (pulls.base_at IS NULL OR excluded.base_at >= pulls.base_at)`;

/** 差分の大きさが分からない（チェック・レビューから知った版）。0 行の差分と分ける */
const UNSIZED = { additions: null, deletions: null, changedFiles: null };

/** 会話で進めた PR の、覚えている変更ファイル（JSON の配列）と、どこまで読めているか */
type AttendedFiles = { touch: string; reach: AttendedReach };

const ATTENDED_FILES = `COALESCE(touch, touch_last) AS touch, CASE WHEN touch IS NULL THEN 'stale'
           WHEN touch_full_sha = touch_sha THEN 'full' ELSE 'partial' END AS reach`;

type PullRefs = { ref: string | null; base: string | null };

/**
 * PR の台帳（表 pulls・pull_revisions）。
 * トランザクションは張らない（呼ぶ側のオーケストレーターの RPC の口が張る）
 */
export class PullLedger {
  private readonly host: PullLedgerHost;

  constructor(host: PullLedgerHost) {
    this.host = host;
  }

  private get sql(): Pick<SqlStorage, "exec"> {
    return this.host.sql;
  }

  /**
   * PR・チェック・レビューの事実を、台帳の pulls・pull_revisions に書き、D1 に書く記録を積む。
   * PR の今の姿は、覚えた出来事より古い（updated_at が前の）ものでは書き直さない（順が入れ替わって届いても、閉じた PR を開き直さない）。
   * PR の版は、その commit を最初に見たときに、何番めの版か（seq）と、積んだ回（core の revisionRun）を決める。
   * Issue を事実から引けなければ、台帳の PR の Issue を使う（チェックが付いた PR が fork でないかは、受け口が見た）
   */
  note(fact: PrFact, seenAt: number): void {
    const known = fact.pr === null ? undefined : this.loadPull(fact.pr);
    const issue = fact.issue ?? known?.issue ?? null;
    if (fact.kind === "pull") {
      this.writePull(fact, known, issue);
      if (issue === null) this.noteReadyFact(fact);
      this.host.enqueue({ kind: "pull", fact });
    } else {
      this.host.enqueue(fact.kind === "check" ? { kind: "check", fact } : { kind: "review", fact });
    }
    this.noteRevision(fact, issue, seenAt);
  }

  private noteRevision(fact: PrFact, issue: number | null, seenAt: number): void {
    const key = revisionOf(fact);
    if (key === null) return;
    this.see(key, issue, fact.kind === "pull" && fact.additions !== null ? fact : null, seenAt);
  }

  private see(
    key: { pr: number; sha: string },
    issue: number | null,
    sized: Pick<PullFact, "additions" | "deletions" | "changedFiles"> | null,
    seenAt: number,
  ): void {
    const found = this.sql
      .exec<RevisionRow>(
        "SELECT seq, issue, run, first_seen_at FROM pull_revisions WHERE pr = ? AND sha = ?",
        key.pr,
        key.sha,
      )
      .toArray()[0];
    const created = !found;
    const revision = found ?? this.newRevision(key, issue, seenAt);
    // 前から知っている版で、足す中身（差分の大きさ）も無ければ、記録を積まない（送り待ちを、事実の記録で膨らませない）
    if (!created && sized === null) return;
    const { additions, deletions, changedFiles } = sized ?? UNSIZED;
    this.host.enqueue({
      kind: "revision",
      pr: key.pr,
      sha: key.sha,
      seq: revision.seq,
      issue: revision.issue ?? issue,
      run: revision.run,
      additions,
      deletions,
      changedFiles,
      firstSeenAt: revision.first_seen_at,
    });
  }

  private writePull(
    fact: PullFact,
    known: { at: number | null } | undefined,
    issue: number | null,
  ): void {
    if (known?.at == null || fact.updatedAt === null || fact.updatedAt >= known.at) {
      this.sql.exec(
        `INSERT INTO pulls (pr, issue, head_sha, open, at, head_ref, author, draft, base_ref, base_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (pr) DO UPDATE SET
             issue = COALESCE(excluded.issue, pulls.issue), head_sha = excluded.head_sha,
             open = excluded.open, at = COALESCE(excluded.at, pulls.at),
             head_ref = COALESCE(excluded.head_ref, pulls.head_ref),
             author = COALESCE(excluded.author, pulls.author),
             draft = COALESCE(excluded.draft, pulls.draft),
             base_ref = CASE WHEN ${NEWER_BASE} THEN excluded.base_ref ELSE pulls.base_ref END,
             base_at = CASE WHEN ${NEWER_BASE} THEN excluded.base_at ELSE pulls.base_at END,
             afk_since = CASE WHEN excluded.open = 1 THEN pulls.afk_since END`,
        fact.pr,
        issue,
        fact.headSha,
        fact.open ? 1 : 0,
        fact.updatedAt,
        fact.headRef,
        fact.author,
        fact.draft === undefined ? null : Number(fact.draft),
        fact.baseRef ?? null,
        fact.baseRef === undefined ? null : fact.updatedAt,
      );
    }
  }

  /** 見直しが読んだ向き先を覚える。at（読み始め）より新しい出来事か見直しが書いた行は、書き直さない */
  noteBase(pr: number, base: string, at: number): void {
    this.sql.exec(
      `UPDATE pulls SET base_ref = ?, base_at = ?
         WHERE pr = ? AND COALESCE(at, 0) <= ? AND COALESCE(base_at, 0) <= ?`,
      base,
      at,
      pr,
      at,
      at,
    );
  }

  /** AFK の間に Approve だけを待っていた印（その AFK の始まり。無ければ null） */
  awaitMark(pr: number): number | null {
    return (
      this.sql
        .exec<{ afk_since: number | null }>("SELECT afk_since FROM pulls WHERE pr = ?", pr)
        .toArray()[0]?.afk_since ?? null
    );
  }

  /** 見直しが読む間に閉じた PR には付けない（外すのはいつでも） */
  markAwaiting(pr: number, since: number | null): void {
    this.sql.exec(
      "UPDATE pulls SET afk_since = CASE WHEN open = 1 THEN ? END WHERE pr = ?",
      since,
      pr,
    );
  }

  private newRevision(
    key: { pr: number; sha: string },
    issue: number | null,
    seenAt: number,
  ): RevisionRow {
    const seq =
      this.sql
        .exec<{ n: number | null }>("SELECT MAX(seq) AS n FROM pull_revisions WHERE pr = ?", key.pr)
        .one().n ?? 0;
    const revision = {
      seq: seq + 1,
      issue,
      run:
        issue === null
          ? null
          : revisionRun(this.host.currentRun(issue), this.host.lastDone(issue), seenAt),
      first_seen_at: seenAt,
    };
    this.sql.exec(
      `INSERT INTO pull_revisions (pr, sha, seq, issue, run, first_seen_at) VALUES (?, ?, ?, ?, ?, ?)`,
      key.pr,
      key.sha,
      revision.seq,
      revision.issue,
      revision.run,
      revision.first_seen_at,
    );
    return revision;
  }

  private loadPull(
    pr: number,
  ): { issue: number | null; open: number; at: number | null } | undefined {
    return this.sql
      .exec<{ issue: number | null; open: number; at: number | null }>(
        "SELECT issue, open, at FROM pulls WHERE pr = ?",
        pr,
      )
      .toArray()[0];
  }

  /** その Issue の、台帳が知っている PR のブランチ（作り直しの `-r<n>` など、形から作れないものを含む） */
  knownRefs(issue: number): string[] {
    return this.sql
      .exec<{ head_ref: string | null }>("SELECT head_ref FROM pulls WHERE issue = ?", issue)
      .toArray()
      .flatMap((r) => (r.head_ref === null ? [] : [r.head_ref]));
  }

  /** その Issue の開いている PR のブランチと向き先（いちばん新しい PR。無ければ null） */
  openPullRef(issue: number): PullRefs | null {
    return (
      this.sql
        .exec<PullRefs>(
          `SELECT head_ref AS ref, base_ref AS base FROM pulls
             WHERE issue = ? AND open = 1 ORDER BY pr DESC LIMIT 1`,
          issue,
        )
        .toArray()[0] ?? null
    );
  }

  /** 開いている、Issue に結ばれない author の PR（会話で進めた PR の候補） */
  unboundPulls(author: string): number[] {
    return this.sql
      .exec<{ pr: number }>(
        `SELECT pr FROM pulls WHERE issue IS NULL AND open = 1 AND head_ref IS NOT NULL
           AND (author IS NULL OR LOWER(author) = LOWER(?)) ORDER BY pr`,
        author,
      )
      .toArray()
      .map((r) => r.pr);
  }

  /** 開いている PR を見直す番号（Issue のブランチの PR なら Issue、author の会話で進めた PR なら PR） */
  openTargets(author: string): number[] {
    const issues = this.sql.exec<{ issue: number }>(
      "SELECT DISTINCT issue FROM pulls WHERE open = 1 AND issue IS NOT NULL ORDER BY issue",
    );
    return [...issues.toArray().map((r) => r.issue), ...this.unboundPulls(author)];
  }

  /** unboundPulls のうち、この PR が draft か */
  unboundDraft(pr: number, author: string): boolean {
    return (
      this.sql
        .exec(
          `SELECT 1 FROM pulls WHERE pr = ? AND issue IS NULL AND open = 1 AND draft = 1
             AND LOWER(author) = LOWER(?)`,
          pr,
          author,
        )
        .toArray().length > 0
    );
  }

  /** チェックが終わったら見直す番号（Issue のブランチの開いている PR なら Issue、author の会話で進めた PR なら PR。ほかは null） */
  checkTarget(pr: number, author: string): number | null {
    return (
      this.sql
        .exec<{ target: number }>(
          `SELECT COALESCE(issue, pr) AS target FROM pulls WHERE pr = ? AND open = 1
             AND (issue IS NOT NULL OR LOWER(author) = LOWER(?))`,
          pr,
          author,
        )
        .toArray()[0]?.target ?? null
    );
  }

  /** 頭がこの commit の、開いている PR（commit status の出来事には PR の番号が無い） */
  openPullsAt(sha: string): number[] {
    return this.sql
      .exec<{ pr: number }>("SELECT pr FROM pulls WHERE head_sha = ? AND open = 1", sha)
      .toArray()
      .map((r) => r.pr);
  }

  private noteReadyFact(fact: PullFact): void {
    if (fact.draft === false || fact.turnedDraft) this.noteReady(fact.pr, fact.headSha);
  }

  /** この頭の commit で Ready になった（draft でない姿を見た・Ready にし終えた） */
  noteReady(pr: number, sha: string | null): void {
    if (sha === null) return;
    this.sql.exec(
      "INSERT INTO pull_ready_heads (pr, sha) VALUES (?, ?) ON CONFLICT DO NOTHING",
      pr,
      sha,
    );
  }

  wasReady(pr: number, sha: string): boolean {
    return (
      this.sql.exec("SELECT 1 FROM pull_ready_heads WHERE pr = ? AND sha = ?", pr, sha).toArray()
        .length > 0
    );
  }

  /** 会話で進めた PR の変更ファイルを読んだ頭（読んでいなければ null） */
  touchSha(pr: number): string | null {
    return this.touchRow(pr)?.touch_sha ?? null;
  }

  /** 会話で進めた PR の、覚えている変更ファイル（一度も読めていなければ null） */
  touchOf(pr: number): AttendedFiles | null {
    const row = this.touchRow(pr);
    return row === undefined || row.touch === null ? null : { touch: row.touch, reach: row.reach };
  }

  private touchRow(
    pr: number,
  ): { touch: string | null; reach: AttendedReach; touch_sha: string | null } | undefined {
    return this.sql
      .exec<{ touch: string | null; reach: AttendedReach; touch_sha: string | null }>(
        `SELECT ${ATTENDED_FILES}, touch_sha FROM pulls WHERE pr = ? AND issue IS NULL`,
        pr,
      )
      .toArray()[0];
  }

  /** 会話で進めた PR の変更ファイルを覚える（full: paths が全部か）。Webhook を取りこぼした頭は、ここで初めて見たことにする（数える期限の起点） */
  rememberTouch(
    pr: number,
    { sha, paths, full }: { sha: string; paths: readonly string[] | null; full: boolean },
    seenAt: number,
  ): void {
    this.see({ pr, sha }, null, null, seenAt);
    this.sql.exec(
      `UPDATE pulls SET touch_last = CASE WHEN ?1 IS NULL THEN COALESCE(touch, touch_last) END,
           touch = ?1, touch_sha = ?2, touch_full_sha = ?3 WHERE pr = ?4 AND issue IS NULL`,
      paths === null ? null : JSON.stringify(paths),
      sha,
      full ? sha : null,
      pr,
    );
  }

  /**
   * 開いていると覚えたままの PR の変更ファイルを消す（消したら true）。閉じたと覚えた PR は数えないので、開き直したときのために
   * 残す。touch_sha も残す（同じ頭で読み直さない）
   */
  forgetTouch(pr: number): boolean {
    const had = this.sql.exec(
      `SELECT 1 FROM pulls WHERE pr = ? AND issue IS NULL AND open = 1
         AND COALESCE(touch, touch_last) IS NOT NULL`,
      pr,
    );
    if (had.toArray().length === 0) return false;
    this.sql.exec("UPDATE pulls SET touch = NULL, touch_last = NULL WHERE pr = ?", pr);
    return true;
  }

  /**
   * 開いている会話で進めた PR の変更ファイルと、その頭・その PR を初めて見た時刻。合図のたびに読む所は、閉じた PR まで
   * 全部読まないように、番号（only）で絞る
   */
  openTouches(
    only: readonly number[] | null = null,
  ): (AttendedFiles & { pr: number; headSeenAt: number; pullSeenAt: number })[] {
    return this.sql
      .exec<AttendedFiles & { pr: number; headSeenAt: number; pullSeenAt: number }>(
        `SELECT p.pr, ${ATTENDED_FILES}, h.first_seen_at AS headSeenAt,
           (SELECT MIN(r.first_seen_at) FROM pull_revisions r WHERE r.pr = p.pr) AS pullSeenAt
         FROM pulls p JOIN pull_revisions h ON h.pr = p.pr AND h.sha = p.touch_sha
         WHERE p.issue IS NULL AND p.open = 1 AND COALESCE(p.touch, p.touch_last) IS NOT NULL
           ${only === null ? "" : "AND p.pr IN (SELECT value FROM json_each(?))"}`,
        ...(only === null ? [] : [JSON.stringify(only)]),
      )
      .toArray();
  }

  /** この番号が、Issue に結ばれない PR のものなら、そのブランチと向き先（Issue の番号・Issue に結ばれた PR なら null） */
  unboundRef(number: number): PullRefs | null {
    return (
      this.sql
        .exec<PullRefs>(
          "SELECT head_ref AS ref, base_ref AS base FROM pulls WHERE pr = ? AND issue IS NULL",
          number,
        )
        .toArray()[0] ?? null
    );
  }

  /** 頭の commit を最初に見た時刻（見ていなければ null） */
  headSeenAt(pr: number, sha: string): number | null {
    return (
      this.sql
        .exec<{ first_seen_at: number }>(
          "SELECT first_seen_at FROM pull_revisions WHERE pr = ? AND sha = ?",
          pr,
          sha,
        )
        .toArray()[0]?.first_seen_at ?? null
    );
  }

  /** その Issue の PR（いちばん新しいもの。閉じた PR も。無ければ null）。会話で進めた PR の番号なら、その PR */
  latestPull(issue: number): number | null {
    return (
      this.sql
        .exec<{ pr: number }>(
          "SELECT pr FROM pulls WHERE issue = ? OR (pr = ? AND issue IS NULL) ORDER BY pr DESC LIMIT 1",
          issue,
          issue,
        )
        .toArray()[0]?.pr ?? null
    );
  }
}
