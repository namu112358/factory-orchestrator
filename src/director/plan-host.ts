import type { RunEndKind } from "../d1/core/runs.ts";
import type { FireWork } from "../dispatch/core/fire-budget.ts";
import type { Limits } from "../dispatch/core/ports.ts";
import type { OwnerStore } from "../dispatch/owner-store.ts";
import type { AfkView } from "../flow/core/afk.ts";
import type { Action, HumanReason, Turn, Work } from "../flow/core/types.ts";
import type { ObservedRead, WriterAnswer } from "../github/observe.ts";
import type { PullLedger } from "../github/pull-ledger.ts";
import type { Naming } from "../repository/core/naming.ts";
import type { AfkSpan } from "./afk-store.ts";
import type { Question } from "./core/plan-ledger.ts";
import type { RemakeStore } from "./remake-store.ts";

/**
 * D1 の plan_shadow に engine = plan で残す。列 turn・work・passed・rule_phase・agree は使わない（NULL のまま。列は残す）
 */
export type PlanReviewRecord = {
  kind: "plan-review";
  id: string;
  issue: number;
  at: number;
  cause: string;
  outcome: ObservedRead["outcome"];
  detail: string | null;
  calls: number;
  phase: string | null;
  wait: string | null;
  job: string | null;
  actions: string | null;
  nextAt: number | null;
  run: number | null;
  statusName: string | null;
  statusCategory: string | null;
  /** GitHub を読み始めてから読み終えるまで（ミリ秒。読めなかったときも測る） */
  readMs: number;
  /** GitHub を読み始めてから、この記録を作るまで（ミリ秒。D1 への書き込みは入らない） */
  totalMs: number;
};

/** D1 の runs の end_kind に書く */
export type RunEndRecord = {
  kind: "run-end";
  issue: number;
  run: number;
  end: RunEndKind;
  at: number;
};

/** GitHub の読みの残りか任意の上限で見直しが全部止まった・早く動き出した（until が null）。D1 の issue_snapshots の控えに書く */
export type PlanStoppedRecord = { kind: "plan-stopped"; until: number | null; at: number };

/** 形は src/director/records.ts の OutboxRecord に合わせる */
type PlanOutbox =
  | PlanReviewRecord
  | RunEndRecord
  | PlanStoppedRecord
  | {
      kind: "approval-enter";
      id: string;
      issue: number;
      pr: number | null;
      sha: string | null;
      from: Turn;
      reason: string;
      at: number;
    }
  | { kind: "approval-leave"; id: string; to: Turn; reason: string; at: number }
  | {
      kind: "action";
      id: string;
      action: Action;
      reason: string;
      deliveryId: string | null;
      at: number;
      processedAt?: number;
      shadow?: boolean;
      owner?: string | null;
    }
  | {
      kind: "transition";
      id: string;
      issue: number;
      from: Turn;
      to: Turn;
      reason: string;
      run: number;
      deliveryId: string | null;
      at: number;
      processedAt?: number;
      work?: Work;
    };

export type PlanHost = {
  /** オーケストレーターの数える包み（読み書きの行を数える） */
  sql: Pick<SqlStorage, "exec">;
  kv: SyncKvStorage;
  env(): Env;
  now(): number;
  transaction<T>(fn: () => T): T;
  enqueue(record: PlanOutbox): void;
  shadow(): boolean;
  limits(): Limits;
  naming(): Naming;
  nextLabelSeq(issue: number): number;
  owners(): OwnerStore;
  /** 起動を待たせるなら、担当者の付け替えを待つ期限か、口が空くいちばん早い時刻（待たせないなら null） */
  fireHold(issue: number, work: FireWork, now: number): number | null;
  /**
   * その Issue に効いている AFK（見直しの前に D1 から読んだ控えで決める）。効かなければ null。assignees は、台帳に写す前の、今読んだ
   * 担当者（無ければ台帳のもの）
   */
  afk(issue: number, now: number, assignees?: readonly string[]): AfkSpan | null;
  /** 今 AFK の人の全員（同じ控えで決める） */
  away(now: number): readonly AfkView[];
  pulls(): PullLedger;
  /** その Issue で前に使った回の番号のいちばん大きいもの（台帳を作るとき、起動する回をこれより上にする） */
  runFloor(issue: number): number;
  enterHuman(issue: number, why: HumanReason | null, now: number): void;
  /** その回が `/done` で渡した問いのコメントと、終わりを受けた時刻（取った記録が無ければ null） */
  question(issue: number, run: number): Question | null;
  /** 回が、取る知らせの来ないまま期限切れで終わった（起動した口のアカウントを休ませるかを決める） */
  unclaimedExpired?(issue: number, run: number, now: number): void;
  githubFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  /** 人の名義の PR を作り直す途中の行（src/director/remake-store.ts） */
  remakes(): RemakeStore;
  /** 覚え → 無ければ GitHub に聞く */
  isWriter(login: string): Promise<WriterAnswer>;
};
