/** 読んだ結果の種類（observe.ts の ObservedRead） */
export type ReadOutcome = "ok" | "not-found" | "failed" | "rate-limited" | "skipped";

/** GitHub を読めなかった（observe.ts の readErrorOf が、Octokit の誤りから作る） */
export class ReadError extends Error {
  readonly outcome: ReadOutcome;
  /** 読む権限が無い（上限の 403 は含まない） */
  readonly denied: boolean;

  constructor(message: string, outcome: ReadOutcome, denied = false) {
    super(message);
    this.outcome = outcome;
    this.denied = denied;
  }
}
