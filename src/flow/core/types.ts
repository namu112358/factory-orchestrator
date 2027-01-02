/** Issue の番。ai: Routine が実装する・外: PR のレビューや CI を待つ・人: 人が決める・待ち: 関門の前で空きを待つ・終わり: マージされたか閉じた */
export type Turn = "ai" | "outside" | "human" | "waiting" | "done";

/** Routine に頼む仕事（意味と手順の置き場は flow.json と docs/jobs/<仕事>.md）。前からある台帳の行は、implement として読む */
export const JOBS = ["refine", "research", "implement", "fix", "rereview", "reassess"] as const;
export type Job = (typeof JOBS)[number];

/** flow.json の triage の kind。exclude は実装しない種類（type:*）で、付いた Issue には、合図があってもリファインメント・実装を起動しない。pair は 2 体で実装するかの指定（pair:*）で、オーケストレーターの判定には使わず、手順書が読む */
export const TRIAGE_KINDS = ["priority", "risk", "effort", "exclude", "pair"] as const;
export type TriageKind = (typeof TRIAGE_KINDS)[number];

/** flow.json の scope が線を引く種類 */
export const SCOPED_KINDS = ["risk", "effort"] as const satisfies readonly TriageKind[];
export type ScopedKind = (typeof SCOPED_KINDS)[number];

/**
 * リファインメントの枠の列。scope: 見立てが自動の範囲（flow.json の scope.auto）に入る・priority: 範囲の外か、見立てがまだ無い
 */
export type RefineLane = "priority" | "scope";

/** AI の番で台帳に持つ「次に起動する仕事」（レビューの起こし直し・見直しは直し、調査はリファインメントの枠に数える） */
export type Work = Exclude<Job, "research" | "rereview" | "reassess">;

/** 口・枠・起動の絞りで、リファインメントとして数える仕事 */
export const countsAsRefine = (job: Job | null): boolean => job === "refine" || job === "research";

/** next:* は人の指示（整えか調査の回の終わりにだけオーケストレーターが 1 度書く）、state:* は自動の表示（人待ちは人も付け外しする） */
export type StatusLabel =
  | "next:refine"
  | "next:research"
  | "next:implement"
  | "next:human"
  | "state:working"
  | "state:needs-answer"
  | "state:needs-help";

/** リファインメントの見立てのラベル（一覧は flow.json の triage。オーケストレーターが書くのは確定のときの 1 度だけ） */
export type AssessLabel = `${"risk" | "effort" | "priority"}:${string}`;

/** オーケストレーターが GitHub に書くラベル */
export type WrittenLabel = StatusLabel | AssessLabel;

/** 保存しない（台帳と今の姿から毎回導く）。human-driven は人が進めている（オーケストレーターは何もしない） */
export type Phase =
  | "refine-wait"
  | "refining"
  | "research-wait"
  | "researching"
  | "implement-wait"
  | "implementing"
  | "review-wait"
  | "approve-wait"
  | "fix-wait"
  | "fixing"
  | "human-wait"
  | "human-driven"
  | "done";

export const PHASES: readonly Phase[] = [
  "refine-wait",
  "refining",
  "research-wait",
  "researching",
  "implement-wait",
  "implementing",
  "review-wait",
  "approve-wait",
  "fix-wait",
  "fixing",
  "human-wait",
  "human-driven",
  "done",
];

export type WaitKind = "answer" | "help";

/** flow.json の ends の、Routine の終わり方と同じ */
export type DoneOutcome =
  | "pr-created"
  | "refined"
  | "refined-interactive"
  | "fixed"
  | "researched"
  | "blocked"
  | "failed";

export const DONE_OUTCOMES: readonly DoneOutcome[] = [
  "pr-created",
  "refined",
  "refined-interactive",
  "fixed",
  "researched",
  "blocked",
  "failed",
];

export const DIRECTOR_ENDS = ["expired", "fire-failed", "fire-mismatch", "stopped"] as const;

/** 台帳には無く、D1 の runs.end_kind にだけ書く終わり方（flow.json の recordEnds） */
export const RECORD_ENDS = ["superseded"] as const;

export type RunEnd = DoneOutcome | (typeof DIRECTOR_ENDS)[number];

/** 人に渡して終えた回。オーケストレーターが next:human と決まった文を 1 度だけ書き、人が合図を付けるまで次を始めない */
export const handedToHuman = (end: RunEnd | null): boolean =>
  end === "refined-interactive" || end === "researched";

/** 台帳に持つ人待ちの理由（定義は flow.json の waits） */
export const WAIT_REASONS = [
  "answer",
  "answer-loop",
  "routine-failed",
  "expired",
  "fire-failed",
  "fire-mismatch",
  "check-halted",
  "fix-limit",
  "ready-failed",
  "pr-closed",
  "human",
  "missing",
  "pr-missing",
  "reopened",
  "gate-missing",
  "pr-merged",
] as const;

export type WaitReason = (typeof WAIT_REASONS)[number];

/** Slack で知らせる人の番の理由（定義は flow.json の slack）。approval は人の番の理由ではない（番は外の番のまま） */
export const HUMAN_REASONS = [
  "approval",
  "answer",
  "help",
  "expired",
  "fire",
  "fire-mismatch",
  "pr-closed",
  "approve",
  "interactive",
  "missing",
  "reopened",
  "gate-missing",
  "pr-merged",
  "other",
] as const;

export type HumanReason = (typeof HUMAN_REASONS)[number];

/** PR の本文の `配った後:` の行に書く、記録の種類（定義は flow.json の afterDeploy） */
export const AFTER_DEPLOY_KINDS = [
  "label",
  "ready",
  "comment",
  "assignee",
  "reviewer",
  "thread-reply",
  "issue-label",
  "issue-split",
  "人",
] as const;

export type AfterDeployKind = (typeof AFTER_DEPLOY_KINDS)[number];

/**
 * 関門で数える Issue の番（plan の見直しの答えから作る。core/plan.ts の gateState）。
 * 関門が読むのは issue・turn・waitingSince・passed と work・lane（枠の種類）だけ。ほかの欄は使わない埋め草（core/gate.ts の
 * initialState の値）。時刻は UNIX 時刻のミリ秒。
 * 待ちの順は、waitingSince の古い順（同じなら番号の小さい順）。
 * passed: 枠を使わない外の番か。Approve 待ち（PR の頭の commit で両方が通り、Ready にした後）・次の衝突の直しまで空けている間・PR の next:human で止めている間。
 */
export type IssueState = {
  issue: number;
  turn: Turn;
  deadline: number | null;
  expired: number;
  stalled: number;
  run: number;
  claimed: boolean;
  waitingSince: number | null;
  work: Work;
  fixes: number;
  ciSha: string | null;
  reviewSha: string | null;
  passed: boolean;
  expiredHuman: boolean;
  /** 関門の待ちの並びの順（小さいほど先。無ければ同じ順として数える） */
  rank?: number;
  /** リファインメントの枠の列（無ければ priority として数える） */
  lane?: RefineLane;
};

/** sha は、PR の頭と同じと確かめたチェックの commit */
type PrHead = { pr: number; sha: string };

/**
 * オーケストレーターが受ける出来事（受け口が GitHub の出来事・知らせから作る。core/github.ts の toTurnEvent）。オーケストレーターは、出来事を「この Issue を
 * 見直せ」という合図としてだけ使い（type は見直しの記録の cause に残る）、中身で番を変えない。生存の知らせ（heartbeat）の run だけは
 * 回の行に書く。at は出来事の時刻（UNIX 時刻のミリ秒）。
 * ready-failed の sha は、Ready にするよう頼んだ PR の頭の commit。
 * resume の auto・ready は、外した後のラベルで読む。
 * answered は、答え待ちを解く人のコメント（github/core/answer.ts。文は持たない）。オーケストレーターは、答え待ちで問いより後のものだけを使う。
 * verify があれば、受け口が書き手（小文字のログイン名）の書き込みの権限を聞けなかった答えの候補。オーケストレーターが見直しで聞き直し、
 * 権限があると分かってから答えとして数える。
 */
export type TurnEvent =
  | { type: "ready"; at: number }
  | { type: "unready"; at: number }
  | { type: "refine"; at: number }
  | { type: "unrefine"; at: number }
  | { type: "claim"; run: number; at: number }
  | { type: "heartbeat"; run: number; at: number }
  | { type: "pr-opened"; at: number }
  | { type: "pr-ready"; at: number }
  | { type: "ci-failed"; at: number }
  | { type: "ci-passed"; head: PrHead; at: number }
  | { type: "review-changes"; at: number }
  | { type: "review-passed"; humanCheck: boolean; head?: PrHead; at: number }
  | { type: "check-halted"; at: number }
  | { type: "pr-closed"; at: number }
  | { type: "ready-failed"; sha: string; at: number }
  | { type: "blocked"; at: number }
  | { type: "hold"; at: number }
  | { type: "resume"; auto: boolean; ready: boolean; at: number }
  | { type: "answered"; commentId: number; at: number; verify?: string }
  | { type: "merged"; at: number }
  | { type: "closed"; at: number }
  | { type: "touch"; at: number };

/**
 * すること。fire: Routine の起動を頼む・label: GitHub のラベルを写す（付けるのが先、外すのが後）・
 * ready: draft の PR を Ready for Review にする（PR の頭が sha のときだけ。受け手が確かめる）。
 * label の seq は、オーケストレーターが Issue ごとに付ける写しの番号（判定の関数は付けない）。受け手は、いちばん新しい写しだけを書く。
 */
export type Action =
  | { type: "fire"; issue: number; run: number; job: Job }
  | { type: "label"; issue: number; add: WrittenLabel[]; remove: WrittenLabel[]; seq?: number }
  /**
   * owner: 担当者に付け、review が true ならレビューを頼む人（回の持ち主。分からなければ null）。前の版で積んだものには無い
   */
  | {
      type: "ready";
      issue: number;
      pr: number;
      sha: string;
      owner?: string | null;
      review?: boolean;
    }
  /** 列から外れた・門のチェックが欠けた AI が作った PR に土台を取り込むか、空の commit（empty）を積む（PR の頭が sha のときだけ。受け手が確かめる。src/director/core/requeue.ts） */
  | {
      type: "update-branch";
      issue: number;
      pr: number;
      sha: string;
      empty: boolean;
      gates: boolean;
    }
  /** 実装の札を付けた人を、Issue の担当者にする（src/flow/core/person.ts の handoffOf）。at: 頼んだ時刻（前の版が積んだ頼みには無い） */
  | { type: "assign"; issue: number; login: string; at?: number }
  /** 整えの回が refined-interactive、調査の回が researched で終えたときと、分けた PR の残りを続けるか決めたとき（note）、1 回だけ書く */
  | {
      type: "comment";
      issue: number;
      run: number;
      body: string;
      note?: "continued" | "continue-held";
    };
