import { autoRefinable } from "../flow/core/triage.ts";
import {
  gatesMissing,
  type Observed,
  type ObservedPull,
  readsCheck,
} from "../github/core/observe.ts";
import type { PrFact } from "../github/core/pulls.ts";
import type { OnRateLimit } from "../github/core/rate-limit.ts";
import {
  readAttendedPull,
  readObserved,
  type ObservedRead,
  type ReadEnv,
} from "../github/observe.ts";
import type { PullLedger } from "../github/pull-ledger.ts";
import { quietAtOf } from "./core/attended.ts";
import { linkedWant, noRunsYet } from "./core/next-work.ts";
import type { PlanSettings } from "./core/plan-ledger.ts";
import type { Ledger } from "./core/plan.ts";
import { madeByAi } from "./core/requeue.ts";
import { stampToKeep } from "./core/sweep-skip.ts";
import { noteAwaiting, tracksOrder } from "./merge-order-store.ts";
import { knownGates } from "./plan-gates.ts";
import type { PlanHost } from "./plan-host.ts";
import { mayHoldAttended } from "./plan-owner.ts";
import { issueRow } from "./plan-store.ts";
import { sessionActiveAt } from "./session-activity.ts";
import { splitRecorded } from "./split-record.ts";

type Engine = {
  settings(): PlanSettings;
  load(issue: number): Ledger;
  sawRateLimit: OnRateLimit;
};

/**
 * 見直しで読んだ姿を、いつのものとして台帳に書くか。読み始めた秒の直前にするのは、読む間に届いた新しい出来事を、古い姿で消さない
 * ため（GitHub の時刻は秒までなので、同じ秒の出来事も新しいものとする）
 */
const readAsOf = (started: number): number => started - (started % 1000) - 1;

/** 見直しが読む今の姿（Issue か、会話で進めた PR）。判定は github/core/observe.ts と github/core/attended.ts */
export class PlanObserve {
  private readonly host: PlanHost;
  private readonly engine: Engine;

  constructor(host: PlanHost, engine: Engine) {
    this.host = host;
    this.engine = engine;
  }

  private get pulls(): PullLedger {
    return this.host.pulls();
  }

  read(issue: number, started: number): Promise<ObservedRead> {
    return this.isUnbound(issue)
      ? this.readAttended(issue, started)
      : this.readIssue(issue, started);
  }

  /** 会話で進めた PR（github/core/attended.ts）の候補の番号 */
  unbound(): number[] {
    return this.pulls.unboundPulls(this.host.naming().prAuthor);
  }

  /**
   * 事実が、会話で進めた PR の見直しになるなら、その番号。PR の出来事ではいつも見直す（変更ファイルと、残ったチェックを数え始める
   * ため）。ほかに、draft の PR は Ready にしてよくなりうる出来事、Ready の PR は見直しが読むチェックの終わり（落ちたことも）で見直す。
   * AFK の間に置いた衝突の PR は、ほかも落ちたら直し、Approve 待ちの印のある PR は、待たなくなったら外すので、レビューと見直しが読むチェックの終わりなら、結果を問わず見直す
   */
  followed(fact: PrFact): number | null {
    const { pr } = fact;
    if (pr === null || !this.isUnbound(pr)) return null;
    return this.wakesHeld(fact, pr) || this.wakes(fact, pr) ? pr : null;
  }

  private wakesHeld(fact: PrFact, pr: number): boolean {
    if (fact.kind === "pull") return false;
    if (!mayHoldAttended(this.host.sql, pr) && this.pulls.awaitMark(pr) === null) return false;
    return fact.kind === "review" || this.reads(fact);
  }

  private wakes(fact: PrFact, pr: number): boolean {
    if (this.draft(pr)) return this.mayPass(fact);
    if (fact.kind === "pull" && issueRow(this.host.sql, pr) !== null) return true;
    if (this.pulls.checkTarget(pr, this.host.naming().prAuthor) !== pr) return false;
    return fact.kind === "pull" ? !this.awaited(pr) : fact.kind === "check" && this.reads(fact);
  }

  private draft(pr: number): boolean {
    return this.pulls.unboundDraft(pr, this.host.naming().prAuthor);
  }

  private reads(check: Parameters<typeof readsCheck>[0]): boolean {
    return readsCheck(check, this.host.naming());
  }

  private mayPass(fact: PrFact): boolean {
    if (fact.kind === "pull") return true;
    if (fact.kind === "review") return fact.state === "approved";
    return fact.conclusion === "success" && this.reads(fact);
  }

  /** もう見直しを待っていれば、その見直しに任せる（土台が進んだ後の見直しを、衝突の計算より前に早めない） */
  private awaited(pr: number): boolean {
    const pending = "SELECT 1 FROM plan_pending WHERE issue = ? AND taken = 0";
    return this.host.sql.exec(pending, pr).toArray().length > 0;
  }

  /**
   * 会話で進めた PR のうち、衝突したことも、Ready にすることも、チェックを待つことも無く、台帳に行を作らないもの。
   */
  untouched(issue: number, { pull }: Observed): boolean {
    if (pull?.attended === undefined || issueRow(this.host.sql, issue) !== null) return false;
    return this.idle(pull, pull.attended);
  }

  private idle(pull: ObservedPull, attended: NonNullable<ObservedPull["attended"]>): boolean {
    if (pull.conflict || pull.conflictPending) return false;
    // 列の中で通っていないものが残る PR も載せる（載せないと、列から外れた出来事で見直せない）
    if (!pull.draft) return attended.ready !== false;
    return attended.ready !== true && attended.unfinished !== true && !gatesMissing(pull);
  }

  /** 読んだ担当者を、起動する回の持ち主に合わせて台帳に写す */
  noteOwner(issue: number, { assignees }: Observed, started: number): void {
    const people = { sender: null, assignee: null, author: null, mark: false, assignees };
    this.host
      .owners()
      .notePeople(issue, people, { at: readAsOf(started), now: started, ownMarkAt: null });
  }

  /** 配る前からある行と、Webhook を取りこぼした向き先の替わりを、読んだ姿で埋め、AFK の間の Approve 待ちの印を付け外しする */
  notePull(issue: number, observed: Observed, started: number): void {
    const { pull } = observed;
    if (pull?.baseRef != null) this.pulls.noteBase(pull.number, pull.baseRef, readAsOf(started));
    noteAwaiting(this.host, issue, observed);
    // 衝突したことの無い会話の PR は台帳に行を作らずに終わるが、順番を決めるときに、担当者がまだ離れているかを台帳で見る
    if (pull?.attended !== undefined && tracksOrder(this.host, issue, observed.assignees)) {
      this.noteOwner(issue, observed, started);
    }
  }

  private isUnbound(number: number): boolean {
    return this.pulls.unboundRef(number) !== null;
  }

  private async readIssue(issue: number, started: number): Promise<ObservedRead> {
    const { host } = this;
    const read = await readObserved(
      host.env() as unknown as ReadEnv,
      issue,
      host.naming(),
      (input, init) => host.githubFetch(input, init),
      {
        logins: [host.owners().runOwner(issue)].flatMap((l) => (l === null ? [] : [l])),
        knownRefs: this.pulls.knownRefs(issue),
        knownGates: knownGates(host.sql, started),
        isWriter: (name) => host.isWriter(name),
        wantFiles: this.wantFiles(issue),
        touchSha: issueRow(host.sql, issue)?.touch_sha ?? null,
        askAuthor: this.askAuthor(issue),
        askAnyAuthor: this.engine.settings().stage === "wide",
        wantLinked: linkedWant(this.engine.load(issue)),
        aiPull: (pr) => madeByAi(this.engine.load(issue), pr),
        onRateLimit: (rate, source) => this.engine.sawRateLimit(rate, source),
      },
    );
    if (read.observed === null) return read;
    return { ...read, observed: await this.withSplitRecord(issue, read.observed) };
  }

  /**
   * 段階が「広い」で、控えも本文の印も無いときだけ、分割の記録を読む（上限が変わるのは、このときだけ）。bot の書いた Issue に
   * 絞らないのは、App を置かない Worker では、子を人のアカウントが作るため
   */
  private async withSplitRecord(issue: number, observed: Observed): Promise<Observed> {
    const known = issueRow(this.host.sql, issue)?.split_origin ?? observed.splitOrigin ?? null;
    if (this.engine.settings().stage !== "wide" || known !== null) return observed;
    try {
      return { ...observed, splitRecorded: await splitRecorded(this.host.env(), issue) };
    } catch (error) {
      console.warn("分割の記録を読めないので、標準の上限で見ます", { issue }, error);
      return observed;
    }
  }

  /** 会話がいつ手を離したかは、衝突しているとき（直しを頼みうるとき）だけ聞く */
  private async readAttended(pr: number, started: number): Promise<ObservedRead> {
    const { host } = this;
    const read = await readAttendedPull(host.env() as unknown as ReadEnv, pr, host.naming(), {
      fetcher: (input, init) => host.githubFetch(input, init),
      onRateLimit: (rate, source) => this.engine.sawRateLimit(rate, source),
      knownGates: knownGates(host.sql, started),
      wasReady: (sha) => this.pulls.wasReady(pr, sha),
      isWriter: (name) => host.isWriter(name),
      readsApproval: (assignees) => tracksOrder(host, pr, assignees),
      wantFiles: (on) => this.engine.settings().overlapGate || tracksOrder(host, pr, on),
      touchSha: this.pulls.touchSha(pr),
    });
    const pull = read.observed?.pull ?? null;
    this.noteReadyHead(pull);
    if (read.observed === null || pull === null || !(pull.conflict || pull.conflictPending)) {
      return read;
    }
    const attended = { quietAt: await this.quietAt(pr, pull.headSha) };
    return { ...read, observed: { ...read.observed, pull: { ...pull, attended } } };
  }

  /** Webhook を取りこぼしても、Ready になった頭を覚える */
  private noteReadyHead(pull: ObservedPull | null): void {
    if (pull?.state === "open" && !pull.draft) this.pulls.noteReady(pull.number, pull.headSha);
  }

  /** Webhook を取りこぼした頭は、見直しが最初に見た時刻（それも無ければ今）から数える */
  private headSeenAt(pr: number, sha: string): number {
    const head = this.engine.load(pr).heads.find((h) => h.pr === pr && h.sha === sha);
    return this.pulls.headSeenAt(pr, sha) ?? head?.firstSeenAt ?? this.host.now();
  }

  /** 会話の動きを読めないときは、今も動いているものとして待つ（会話と同じブランチを同時に直さない） */
  private async quietAt(pr: number, sha: string): Promise<number> {
    const seenAt = this.headSeenAt(pr, sha);
    try {
      return quietAtOf(seenAt, await sessionActiveAt(this.host.env(), pr));
    } catch (error) {
      console.warn("会話が最後に動いた時刻を読めないので、直しを待ちます", { pr }, error);
      return quietAtOf(seenAt, this.host.now());
    }
  }

  /** PR の変更ファイルは、入れる順を決める PR か、重なりを確かめる実装の待ちがあるときだけ読む（頭ごとに 1 回。無ければ見積もりで数える） */
  private wantFiles(issue: number): boolean {
    if (tracksOrder(this.host, issue)) return true;
    if (!this.engine.settings().overlapGate) return false;
    return (
      this.host.sql
        .exec(
          "SELECT 1 FROM plan_issues WHERE turn = 'waiting' AND job = 'implement' AND issue != ? LIMIT 1",
          issue,
        )
        .toArray().length > 0
    );
  }

  /** 台帳に控える印。決めて台帳を書く前に呼ぶ（起動した後は、書いた人の権限を聞いたかが分からなくなる） */
  stampOf(issue: number, { observed, stamp }: ObservedRead): string | null {
    const picks = observed !== null && autoRefinable(observed.labels) && this.askAuthor(issue);
    return stampToKeep(observed, stamp ?? null, picks);
  }

  /** 新しい Issue を自動で拾うかを決めるために、書いた人を聞くか */
  private askAuthor(issue: number): boolean {
    return this.engine.settings().autoRefine && noRunsYet(this.engine.load(issue));
  }
}
