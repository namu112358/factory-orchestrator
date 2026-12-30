/** 休みの Claude のアカウントの再開の、管理画面の Worker と本体の Worker の間の決まり */

/** 頼んでから、本体の Worker が受けるまでの期限 */
export const RESUME_START_MS = 60_000;

/** not-resting: もう解けているか、休みの終わりを過ぎて試している */
export type Resumed = "resumed" | "not-resting" | "not-live";

export type ResumeResult = "queued" | "running" | "failed" | Resumed;
