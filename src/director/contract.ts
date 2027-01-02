import type { FireRateLimit } from "../dispatch/core/dispatch.ts";
import type { People } from "../flow/core/person.ts";
import type { TurnEvent } from "../flow/core/types.ts";
import type { PrFact } from "../github/core/pulls.ts";

export type { JudgedPull, RemakeMove, RemakeSource } from "./core/remake.ts";

/**
 * deliveryId で重複を捨てる。出来事は「この Issue を見直せ」という合図としてだけ使う（docs/design/director.md）。
 * event が null のときは、事実だけを書く（番の出来事にならない出来事。issue は、引けなければ 0）。
 * receivedAt: PR の版を最初に見た時刻に使う（無ければオーケストレーターの時刻）
 */
export type Delivery = {
  deliveryId: string;
  issue: number;
  event: TurnEvent | null;
  /** 回の持ち主を決める材料（src/flow/core/person.ts） */
  people?: People;
  pull?: PrFact;
  /** 土台のブランチが進んだ。開いた PR のある Issue を見直す */
  baseMoved?: true;
  receivedAt?: number;
};

/**
 * 受け口が D1 に書けなかった記録を、オーケストレーターの送り待ちに積んで後で書く。
 * 文は、同じ記録を 2 回書いても 1 行になる形（`ON CONFLICT ... DO NOTHING` など）にする
 */
export type RecordStatement = { sql: string; params: (string | number | null)[] };

/**
 * go のときは、試みの ID（結果を渡すときに添える）と、次に試す起動の口の名前（src/dispatch/core/ports.ts）と、起動の文に入れる
 * 起動の札（claimToken）を返す。受け手は、口の名前から URL とトークンを引く（オーケストレーターは値を持たない）。
 * stale: その回はもう待っていない・busy: 別の受け手が起動している・待っている・どの口も起動の上限（429）で待っている
 * （retryAfterSeconds 秒後に受け直す）。回の持ち主の口も既定の口も無い・どの口も使い切ったなら、起動せずに人の番にして
 * failed を返す
 */
export type BeginFire =
  | { go: true; attemptId: string; port: string; claimToken: string }
  | { go: false; reason: "fired" | "failed" | "stale" }
  | { go: false; reason: "busy"; retryAfterSeconds: number };

/**
 * `/fire` を呼んだ結果（受け手が渡す）。httpStatus: 通信の失敗は null・
 * attemptId: beginFire が返した試みの ID（その試みの記録に結果を書く。無ければ別の行にする）・
 * port: 429 を口ごとに数える・rateLimit: 応答を受けたときだけ（src/dispatch/core/dispatch.ts の fireRateLimit）
 */
export type FireResult = (
  | { kind: "fired"; sessionId: string | null; sessionUrl: string | null }
  | { kind: "rate-limited"; delaySeconds: number }
  | { kind: "error"; retryable: boolean }
) & {
  calledAt: number;
  httpStatus: number | null;
  attemptId?: string;
  port?: string;
  rateLimit?: FireRateLimit;
};

/**
 * stale: もっと新しい写しがある・もう書いた（受け取って捨てる）・
 * busy: 同じ Issue の別の写しを書いている（retryAfterSeconds 秒後に受け直す）
 */
export type BeginLabel =
  | { go: true }
  | { go: false; reason: "stale" }
  | { go: false; reason: "busy"; retryAfterSeconds: number };

/**
 * `GET /state` の `d1`。since: 今の状態（書ける・書けない）になった時刻（一度も書いていなければ null）・
 * dead: 何度書いても落ちたので、別の表へ移した記録の数・writtenThisHour: この時間帯（時刻の時間帯）に書いた行の数・
 * drainEndsAt: 今のペースで送り待ちを書き終える見込みの時刻（送り待ちが空なら null）
 */
export type D1Status = {
  failing: boolean;
  since: number | null;
  error: string | null;
  pending: number;
  undispatched: number;
  dead: number;
  writtenThisHour: number;
  rowsPerHour: number;
  drainEndsAt: number | null;
  /** 溜め置きの行の数の上限（細かい記録だけに効く） */
  outboxLimit: number;
  /** 今日（UTC）溜めずに捨てた細かい記録の数（理由ごと） */
  dropped: { day: string; overLimit: number; throttled: number };
};

/** gaveUp: 起動をあきらめて人の番にした・delaySeconds: やり直さなければ null */
export type FireOutcome = { gaveUp: boolean; delaySeconds: number | null };

/** 影かどうか。設定の値（`DIRECTOR_MODE`）が "live" のときだけ影でない。ほかの値・値が無いときは影（"paused" も影） */
export function isShadow(mode: string | undefined): boolean {
  return mode !== "live";
}

/**
 * 止め札（`DIRECTOR_MODE` が "paused"）。影の止め方に足して、動いているセッションも止める（`/owner` は stale・`/claim` は取らせない）。
 * "shadow" ではしない（影で試している間に、前の仕組みのセッションを止めないため）
 */
export function isPaused(mode: string | undefined): boolean {
  return mode === "paused";
}
