import type { BeginFire, BeginLabel, FireOutcome, FireResult } from "../director/contract.ts";
import type { FireRequest, LabelSync, ReadyRequest } from "./core/dispatch.ts";

/** 起動の受け手がオーケストレーターに聞く口（テストで、別の名前のオーケストレーターに差し替える） */
export type FireDirector = {
  beginFire(request: FireRequest): Promise<BeginFire>;
  dropFire(request: FireRequest): Promise<void>;
  fireResult(request: FireRequest, result: FireResult): Promise<FireOutcome>;
};

/**
 * 写しの受け手がオーケストレーターに聞く口（テストで、別の名前のオーケストレーターに差し替える）。
 * endLabel の gaveUp: 写しをあきらめた（`GET /state` に出す）。
 * readyFailed: PR を Ready にするのをあきらめた（人待ちにする）。
 * heldByAi: AI の回がその Issue を持っているか
 */
export type LabelDirector = {
  beginLabel(sync: LabelSync): Promise<BeginLabel>;
  endLabel(sync: LabelSync, written: boolean, gaveUp?: boolean): Promise<void>;
  readyFailed(request: ReadyRequest): Promise<void>;
  heldByAi(issue: number): Promise<boolean>;
};

/** 受け手が外に出るときに使うもの（テストで、偽の `/fire`・偽の GitHub に差し替える） */
export type Deps = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now: () => number;
  /** 置き直すまで待つ（テストで、実時間を待たないために差し替える） */
  sleep?: (ms: number) => Promise<void>;
};

export const defaultDeps = (): Deps => ({
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
});
