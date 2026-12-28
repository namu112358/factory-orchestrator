/** Slack の宛先の形と、テスト送信の、管理画面の Worker と本体の Worker の間の決まり */

export const SLACK_USER = /^[UW][A-Z0-9]{2,}$/u;
export const SLACK_CHANNEL = /^[CG][A-Z0-9]{2,}$/u;

/** 頼んでから、本体の Worker が受けるまでの期限 */
export const SLACK_TEST_START_MS = 60_000;

/** テスト送信の終わり方。Slack が断ったときは、Slack の誤りの名前がそのまま入る */
export type SlackTestResult = "sent" | "paused" | "no-token" | "no-target" | "unreachable";
