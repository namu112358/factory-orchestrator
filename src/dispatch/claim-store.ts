import type { SqlExec } from "../d1/sql-meter.ts";
import type { AutoLine } from "../flow/core/flow.ts";
import { limitOf } from "../flow/core/limits.ts";
import type { Remaining } from "../flow/core/remaining.ts";
import { START_DEADLINE_MS } from "../flow/core/rules.ts";
import type { DoneOutcome, Job } from "../flow/core/types.ts";
import type { RunDone } from "../github/core/pulls.ts";
import type { PullLedger } from "../github/pull-ledger.ts";
import type { AccountRestStore } from "./account-rest-store.ts";
import { launchVerdict, type ClaimAuth, type LaunchVerdict } from "./core/launch-token.ts";
import type { OwnerAnswer } from "./core/owner.ts";
import type { Pair } from "./core/pair.ts";
import type { PreReview } from "./core/prereview.ts";
import type { Refusal } from "./core/refuse.ts";
import { outcomeFits, type ClaimInput, type DoneInput } from "./core/run.ts";

/**
 * 取れたときだけ、仕事の種類と、その回だけに効く合言葉と、ブランチの名前を決める材料（src/repository/core/naming.ts の claimBranch）を返す
 */
export type ClaimResult =
  | { claimed: false }
  /** 起動の札が通らなかった（記録も番も書かない） */
  | { claimed: false; denied: Exclude<LaunchVerdict, "ok"> }
  | {
      claimed: true;
      job: Job;
      token: string;
      /** どちらで通したか（起動の札で名乗ったのに無ければ、札を見ない前の版のオーケストレーターが答えた） */
      auth?: ClaimAuth;
      /** 回の持ち主のログイン名（分からなければ null） */
      owner?: string | null;
      /** その Issue の開いている PR のブランチ（いちばん新しい PR。無ければ null） */
      pullRef?: string | null;
      /** 会話で進めた PR の直しなら、そのブランチ（番号は issue と同じ。ほかは null） */
      attendedRef?: string | null;
      /** pullRef か attendedRef の PR の、今の向き先（分からなければ null。前の版のオーケストレーターの答えには無い） */
      pullBase?: string | null;
      /** 自動で進める上限の線（前の版のオーケストレーターの答えには無い） */
      autoLine?: AutoLine;
      /** 分けた PR の続きの実装なら、前の回が残した分 */
      remaining?: Remaining | null;
      /** 積む実装の回が始めるブランチ（下の層。無ければ、既定のブランチから） */
      stackBase?: string | null;
    };

/**
 * conflict: 前に違う終わり方を受けた・
 * mismatch: 終わり方が、回を取ったときの仕事に合わない（例: 整えの回の pr-created。受けないので、Routine は failed で呼び直せる）
 */
export type FinishResult =
  | { ok: true; outcome: DoneOutcome }
  | { ok: false; reason: "unauthorized" | "stale" | "conflict" | "mismatch" };

/** repeated: 前に同じ終わり方を受けた（呼び直し） */
export type CheckResult =
  /** owner: 回の持ち主（AI が作った PR の担当者に足す。分からなければ null） */
  | { ok: true; outcome: DoneOutcome; repeated: boolean; owner: string | null; job: Job | null }
  | { ok: false; reason: "unauthorized" | "stale" | "conflict" | "mismatch" };

/** assessed: 見立てをもう確定したので、来た見立ては捨てる */
export type DoneCheck = CheckResult & { assessed: boolean };

type Verdict = "unauthorized" | "fresh" | "duplicate" | "conflict" | "stale" | "mismatch";

const resultOf = (verdict: Verdict, outcome: DoneOutcome): FinishResult =>
  verdict === "fresh" || verdict === "duplicate"
    ? { ok: true, outcome }
    : { ok: false, reason: verdict };

/** `/claim` を受けた（取れなかった呼び出しも残す） */
export type ClaimRecord = {
  kind: "claim";
  id: string;
  issue: number;
  run: number;
  job: Job | null;
  claimed: boolean;
  /** 呼んだセッションが名乗った ID（無ければ null） */
  sessionId?: string | null;
  /** Routine に貼った指示文の版（前の指示文は送らないので null） */
  paste?: number | null;
  at: number;
};

/** 合言葉が合った `/done` を受けた */
export type DoneRecord = {
  kind: "done";
  id: string;
  issue: number;
  run: number;
  outcome: DoneOutcome;
  result: "accepted" | "duplicate" | "stale" | "conflict" | "mismatch";
  /** push の前のレビューの結果（形の合う項目だけ。無ければ持たない） */
  prereview?: PreReview;
  /** 2 体で実装した回の結果（受けた終わりの分だけを D1 に残す） */
  pair?: Pair;
  at: number;
};

type ClaimRow = {
  token_hash: string;
  job: Job;
  outcome: DoneOutcome | null;
  session_id: string | null;
};

/** オーケストレーターが渡すもの。差し替えの口を引けるよう、enqueue などは呼ぶたびにオーケストレーターから引く */
type ClaimStoreHost = {
  /** オーケストレーターの数える包み */
  sql: SqlExec;
  enqueue(record: ClaimRecord | DoneRecord): void;
  /** 台帳でその回を取る。取れたら仕事の種類（取れなければ null） */
  claim(issue: number, run: number, now: number): Job | null;
  /** 台帳でその回の終わりを受けられるか */
  canFinish(issue: number, run: number): boolean;
  /** 台帳にその回の終わりを書く */
  finish(
    done: Pick<DoneInput, "issue" | "run" | "outcome" | "assessment" | "remaining">,
    now: number,
  ): void;
  runOwner(issue: number): string | null;
  autoLine(issue: number): AutoLine;
  /** 続きの実装の回に渡す残り（続きでなければ null） */
  carried(issue: number): Remaining | null;
  /** 積む実装の回が始めるブランチ（無ければ null） */
  stackBase(claim: { issue: number; run: number }): string | null;
  accountRest(): AccountRestStore;
  pulls(): PullLedger;
  /** 取った回が、まだ今の回か（`/owner`） */
  claimOwner(claim: { issue: number; run: number; outcome: string | null }): OwnerAnswer;
};

export function initClaimsTable(sql: SqlExec): void {
  sql.exec(`
      CREATE TABLE IF NOT EXISTS claims (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        job TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        outcome TEXT,
        done_at INTEGER,
        PRIMARY KEY (issue, run)
      );
      CREATE TABLE IF NOT EXISTS claim_tokens (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        token_hash TEXT NOT NULL,
        PRIMARY KEY (issue, run, token_hash)
      );
      -- 起動の札（回ごとに、最後に /fire を呼んだときの 1 つだけ）。used_by・used_at: 札で名乗ったセッションと時刻
      CREATE TABLE IF NOT EXISTS launch_tokens (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        token_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_by TEXT,
        used_at INTEGER,
        PRIMARY KEY (issue, run)
      );
    `);
}

export type ClaimAuthSummary = Record<ClaimAuth, { count: number; lastAt: number | null }>;

type Secret = { token: string; hash: string };

/** given: 渡された札の SHA-256 */
export type OwnerByToken = { issue: number; run: number; given: ArrayBuffer };

/**
 * 同じセッションの呼び直しで足せる合言葉の数。呼び直し続けるセッションでも、合言葉の行が際限なく増えないように
 */
export const MAX_RECLAIMS = limitOf("reclaims");

// claims.session_id: 回を取ったセッションが名乗った ID（生存の知らせを、Issue と回に結ぶ）
export function addClaimSessionColumn(
  addColumn: (table: string, column: string, type: string) => void,
): void {
  addColumn("claims", "session_id", "TEXT");
}

// claims.comment_id: `/done` が渡した、問いを書いたコメントの番号（文は持たない。無ければ NULL）
export function addClaimCommentColumn(
  addColumn: (table: string, column: string, type: string) => void,
): void {
  addColumn("claims", "comment_id", "INTEGER");
}

// claims.auth: 回を取った `/claim` を、共有の合言葉（key）と起動の札（token）のどちらで通したか（前からの行は NULL）
export function addClaimAuthColumn(
  addColumn: (table: string, column: string, type: string) => void,
): void {
  addColumn("claims", "auth", "TEXT");
}

const encoder = new TextEncoder();

/** 推し量れない合言葉（32 バイトの乱数を base64url にしたもの） */
function newToken(): string {
  return crypto
    .getRandomValues(new Uint8Array(32))
    .toBase64({ alphabet: "base64url", omitPadding: true });
}

/** 合言葉・札と、オーケストレーターが持つ SHA-256（16 進） */
export async function newSecret(): Promise<{ token: string; hash: string }> {
  const token = newToken();
  return { token, hash: toHex(await sha256(token)) };
}

export function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", encoder.encode(text));
}

function toHex(buffer: ArrayBuffer): string {
  return new Uint8Array(buffer).toHex();
}

/**
 * 起動の札を置く（`/fire` を呼ぶ直前）。同じ回の前の札は効かなくする（起動し直し）。前の回の札は要らないので消す
 */
export function issueLaunch(
  sql: SqlExec,
  { issue, run }: { issue: number; run: number },
  tokenHash: string,
  now: number,
): void {
  sql.exec("DELETE FROM launch_tokens WHERE issue = ? AND run < ?", issue, run);
  sql.exec(
    `INSERT INTO launch_tokens (issue, run, token_hash, expires_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (issue, run) DO UPDATE SET
       token_hash = excluded.token_hash, expires_at = excluded.expires_at, used_by = NULL, used_at = NULL`,
    issue,
    run,
    tokenHash,
    now + START_DEADLINE_MS,
  );
}

/**
 * 回を取る・終える（表 claims）。
 * トランザクションは張らない（呼ぶ側のオーケストレーターの RPC の口が張る）
 */
export class ClaimStore {
  private readonly host: ClaimStoreHost;

  constructor(host: ClaimStoreHost) {
    this.host = host;
  }

  private get sql(): SqlExec {
    return this.host.sql;
  }

  /** 起動の札を確かめる（読むだけ）。unused: まだだれも使っていない札か */
  private judgeLaunch(
    input: ClaimInput,
    given: ArrayBuffer,
    now: number,
  ): { verdict: LaunchVerdict; unused: boolean } {
    const row = this.sql
      .exec<{
        token_hash: string;
        expires_at: number;
        used_by: string | null;
        used_at: number | null;
      }>(
        "SELECT token_hash, expires_at, used_by, used_at FROM launch_tokens WHERE issue = ? AND run = ?",
        input.issue,
        input.run,
      )
      .toArray()[0];
    const fits =
      row !== undefined && crypto.subtle.timingSafeEqual(Uint8Array.fromHex(row.token_hash), given);
    const verdict = launchVerdict(
      row ? { expiresAt: row.expires_at, usedBy: row.used_by, usedAt: row.used_at } : null,
      fits,
      input.sessionId,
      now,
    );
    return { verdict, unused: row?.used_at === null };
  }

  /** 起動の札を確かめ、通ったら使った印を付ける（取り直しでは、最初に使ったセッションと時刻のまま） */
  private useLaunch(input: ClaimInput, given: ArrayBuffer, now: number): LaunchVerdict {
    const { verdict, unused } = this.judgeLaunch(input, given, now);
    if (verdict === "ok" && unused) {
      this.sql.exec(
        "UPDATE launch_tokens SET used_by = ?, used_at = ? WHERE issue = ? AND run = ?",
        input.sessionId ?? null,
        now,
        input.issue,
        input.run,
      );
    }
    return verdict;
  }

  /**
   * 回を取れるかを決め、取れたら記録する。取れなかった呼び出しも記録を積む。
   * 起動の札が通らなければ、何も書かずに断る
   */
  claim(input: ClaimInput & { launch?: ArrayBuffer }, issued: Secret, now: number): ClaimResult {
    if (input.launch !== undefined) {
      const verdict = this.useLaunch(input, input.launch, now);
      if (verdict !== "ok") return { claimed: false, denied: verdict };
    }
    const auth = input.launch === undefined ? "key" : "token";
    const r = this.claimSync(input, issued, now, auth);
    this.record(input, r.claimed ? r.job : null, now);
    return r.claimed ? { ...r, auth } : r;
  }

  /**
   * 止めている間に届いた `/claim` を、取れなかったものとして記録だけする（管理画面が「届かなかった」と読まないように）。
   * 札は、止め札を外した後に取り直せるよう、使った印を付けない。通らない札では、確かめていない相手に行を書かせない
   */
  notePaused(input: ClaimInput & { launch?: ArrayBuffer }, now: number): void {
    if (input.launch && this.judgeLaunch(input, input.launch, now).verdict !== "ok") return;
    this.record(input, null, now);
  }

  /** job: 取れた回の仕事（取れなければ null） */
  private record(input: ClaimInput, job: Job | null, now: number): void {
    this.host.enqueue({
      kind: "claim",
      id: crypto.randomUUID(),
      issue: input.issue,
      run: input.run,
      job,
      claimed: job !== null,
      sessionId: input.sessionId ?? null,
      paste: input.paste ?? null,
      at: now,
    });
  }

  private claimSync(input: ClaimInput, issued: Secret, now: number, auth: ClaimAuth): ClaimResult {
    const { token, hash: tokenHash } = issued;
    const held = this.loadClaim(input.issue, input.run);
    if (held) return this.reclaim(held, input, token, tokenHash);
    // いちばん新しい回で、まだ終わらず取られていなければ取れる
    const job = this.host.claim(input.issue, input.run, now);
    if (job === null) return { claimed: false };
    this.sql.exec(
      `INSERT INTO claims (issue, run, job, token_hash, claimed_at, session_id, auth) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      input.issue,
      input.run,
      job,
      tokenHash,
      now,
      input.sessionId ?? null,
      auth,
    );
    // 取る知らせが来た（そのアカウントの休みを解く・続いた期限切れを数え直す）
    this.host.accountRest().runResolved(input.issue, input.run, "claimed", now);
    return { claimed: true, job, token, ...this.workRefs(input, job) };
  }

  private workRefs({ issue, run }: { issue: number; run: number }, job: Job) {
    const pulls = this.host.pulls();
    const own = pulls.openPullRef(issue);
    const attended = pulls.unboundRef(issue);
    return {
      owner: this.host.runOwner(issue),
      pullRef: own?.ref ?? null,
      attendedRef: attended?.ref ?? null,
      pullBase: (attended ?? own)?.base ?? null,
      autoLine: this.host.autoLine(issue),
      remaining: job === "implement" ? this.host.carried(issue) : null,
      stackBase: this.host.stackBase({ issue, run }),
    };
  }

  /**
   * 取った回への呼び直し。取ったのと同じセッションが名乗っていて、回がまだ終わっていなければ、取れたものとして答える
   * （Bash は呼び出しをまたいで変数を持ち越さず、合言葉を取り直そうと呼び直したセッションが「取れない」に従って黙って止まった）。
   * 合言葉はハッシュしか持たないので出し直し、前の合言葉も効いたままにする（前の答えの合言葉で /done を送るセッションがある）。
   * 取った時刻・台帳には触らない（呼び直しで期限を延ばさない）
   */
  private reclaim(
    held: ClaimRow,
    input: ClaimInput,
    token: string,
    tokenHash: string,
  ): ClaimResult {
    const same = input.sessionId !== undefined && held.session_id === input.sessionId;
    if (!same || held.outcome !== null || !this.host.canFinish(input.issue, input.run)) {
      return { claimed: false };
    }
    if (this.extraHashes(input.issue, input.run).length >= MAX_RECLAIMS) return { claimed: false };
    this.sql.exec(
      "INSERT INTO claim_tokens (issue, run, token_hash) VALUES (?, ?, ?)",
      input.issue,
      input.run,
      tokenHash,
    );
    return { claimed: true, job: held.job, token, ...this.workRefs(input, held.job) };
  }

  /** 札のハッシュが、その回のいちばん新しい起動のものか（宛先違いの知らせ。札は使ったことにしない） */
  launchFits({ issue, run, tokenHash }: Refusal): boolean {
    const row = this.sql
      .exec<{ token_hash: string }>(
        "SELECT token_hash FROM launch_tokens WHERE issue = ? AND run = ?",
        issue,
        run,
      )
      .toArray()[0];
    return (
      row !== undefined &&
      crypto.subtle.timingSafeEqual(
        Uint8Array.fromHex(row.token_hash),
        Uint8Array.fromHex(tokenHash),
      )
    );
  }

  /** 終わりを受ける。given: 渡された合言葉の SHA-256 */
  finish(input: DoneInput & { token: string }, given: ArrayBuffer, now: number): FinishResult {
    const verdict = this.judge(input, given);
    if (verdict === "unauthorized") return { ok: false, reason: "unauthorized" };
    this.host.enqueue({
      kind: "done",
      id: crypto.randomUUID(),
      issue: input.issue,
      run: input.run,
      outcome: input.outcome,
      result: verdict === "fresh" ? "accepted" : verdict,
      ...(input.prereview ? { prereview: input.prereview } : {}),
      ...(input.pair ? { pair: input.pair } : {}),
      at: now,
    });
    if (verdict === "fresh") this.accept(input, now);
    return resultOf(verdict, input.outcome);
  }

  /**
   * 終わりを受けられるかだけを答える（記録も番も書かない）。`/done` が AI の PR を作る前に、合言葉と回を確かめる
   * （受けられない `/done` で PR を作らない）
   */
  check(input: DoneInput & { token: string }, given: ArrayBuffer): CheckResult {
    const verdict = this.judge(input, given);
    const result = resultOf(verdict, input.outcome);
    if (!result.ok) return result;
    return {
      ...result,
      repeated: verdict === "duplicate",
      owner: this.host.runOwner(input.issue),
      job: this.loadClaim(input.issue, input.run)?.job ?? null,
    };
  }

  /** fresh: まだ終わりを受けていない回に、仕事に合う終わり方が届いた */
  private judge(input: DoneInput, given: ArrayBuffer): Verdict {
    const row = this.loadClaim(input.issue, input.run);
    if (!row || !this.tokenFits(row, input, given)) return "unauthorized";
    if (row.outcome !== null) return row.outcome === input.outcome ? "duplicate" : "conflict";
    if (!this.host.canFinish(input.issue, input.run)) return "stale";
    // 終わり方が、回を取ったときの仕事に合わなければ受けない（終わり方を残さないので、合う終わり方で呼び直せる）
    return outcomeFits(row.job, input.outcome) ? "fresh" : "mismatch";
  }

  private accept(input: DoneInput, now: number): void {
    // 人待ちの入り（src/slack/human-entries.ts の enter）が読むので、見直しに渡す前に書く
    if (input.commentId !== undefined) {
      this.sql.exec(
        "UPDATE claims SET comment_id = ? WHERE issue = ? AND run = ?",
        input.commentId,
        input.issue,
        input.run,
      );
    }
    this.host.finish(input, now);
    this.sql.exec(
      "UPDATE claims SET outcome = ?, done_at = ? WHERE issue = ? AND run = ?",
      input.outcome,
      now,
      input.issue,
      input.run,
    );
  }

  /**
   * 取った回を、どちらで通したか（`GET /state` の claimAuth）。共有の合言葉を受けなくする前に、もう使われていないことを確かめる
   */
  authSummary(): ClaimAuthSummary {
    const summary: ClaimAuthSummary = {
      key: { count: 0, lastAt: null },
      token: { count: 0, lastAt: null },
    };
    const rows = this.sql
      .exec<{ auth: string; n: number; last_at: number }>(
        "SELECT auth, COUNT(*) AS n, MAX(claimed_at) AS last_at FROM claims WHERE auth IS NOT NULL GROUP BY auth",
      )
      .toArray();
    for (const row of rows) {
      if (row.auth === "key" || row.auth === "token") {
        summary[row.auth] = { count: row.n, lastAt: row.last_at };
      }
    }
    return summary;
  }

  /** Issue のいちばん新しい、終わりを受けた回（版を積んだ回を決めるのに使う。core の revisionRun） */
  lastDone(issue: number): RunDone | null {
    const row = this.sql
      .exec<{ run: number; outcome: string; done_at: number }>(
        `SELECT run, outcome, done_at FROM claims
         WHERE issue = ? AND outcome IS NOT NULL AND done_at IS NOT NULL
         ORDER BY run DESC LIMIT 1`,
        issue,
      )
      .toArray()[0];
    return row ? { run: row.run, outcome: row.outcome, at: row.done_at } : null;
  }

  /** 答え待ちは、止めた回（いちばん新しい回）が `/done` で渡した問いのコメント */
  lastCommentId(issue: number): number | null {
    return (
      this.sql
        .exec<{ comment_id: number | null }>(
          "SELECT comment_id FROM claims WHERE issue = ? ORDER BY run DESC LIMIT 1",
          issue,
        )
        .toArray()[0]?.comment_id ?? null
    );
  }

  /** 答え待ちの問いより後の答えかを決める材料（回の問いのコメントと、終わりを受けた時刻。取った記録が無ければ null） */
  question(issue: number, run: number): { commentId: number | null; doneAt: number | null } | null {
    const row = this.sql
      .exec<{ comment_id: number | null; done_at: number | null }>(
        "SELECT comment_id, done_at FROM claims WHERE issue = ? AND run = ?",
        issue,
        run,
      )
      .toArray()[0];
    return row ? { commentId: row.comment_id, doneAt: row.done_at } : null;
  }

  /** `/owner` を回ごとの札（`/claim` が返した token）で聞く。札がその回のものでなければ null */
  ownerByToken({ issue, run, given }: OwnerByToken): OwnerAnswer | null {
    const row = this.loadClaim(issue, run);
    if (!row || !this.tokenFits(row, { issue, run }, given)) return null;
    return this.host.claimOwner({ issue, run, outcome: row.outcome });
  }

  private tokenFits(
    row: ClaimRow,
    input: { issue: number; run: number },
    given: ArrayBuffer,
  ): boolean {
    const hashes = [row.token_hash, ...this.extraHashes(input.issue, input.run)];
    return hashes.some((h) => crypto.subtle.timingSafeEqual(Uint8Array.fromHex(h), given));
  }

  private extraHashes(issue: number, run: number): string[] {
    return this.sql
      .exec<{ token_hash: string }>(
        "SELECT token_hash FROM claim_tokens WHERE issue = ? AND run = ?",
        issue,
        run,
      )
      .toArray()
      .map((r) => r.token_hash);
  }

  private loadClaim(issue: number, run: number): ClaimRow | null {
    const rows = this.sql
      .exec<ClaimRow>(
        "SELECT token_hash, job, outcome, session_id FROM claims WHERE issue = ? AND run = ?",
        issue,
        run,
      )
      .toArray();
    return rows[0] ?? null;
  }
}
