/** Slack の宛先の形と、テスト送信の、管理画面の Worker と本体の Worker の間の決まり */

import * as v from "valibot";

export const SLACK_USER = /^[UW][A-Z0-9]{2,}$/u;
export const SLACK_CHANNEL = /^[CG][A-Z0-9]{2,}$/u;

/** JSON のオブジェクトだけを読む（配列は、形の誤り） */
const usersSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.check((json) => !Array.isArray(json)),
  v.record(v.string(), v.unknown()),
);

const pairSchema = v.tuple([
  v.pipe(v.string(), v.nonEmpty()),
  v.pipe(v.string(), v.regex(SLACK_USER)),
]);

const isPair = (pair: [string, unknown]): pair is [string, string] => v.is(pairSchema, pair);

/** 読めなければ null */
function pairsOf(text: string | undefined): [string, unknown][] | null {
  const read = v.safeParse(usersSchema, text);
  return read.success ? Object.entries(read.output) : null;
}

/** 変数 SLACK_USERS（例: `{"octocat":"U0123ABCD"}`）。形の合わない組・読めない JSON は捨てる */
export const parseSlackUsers = (text: string | undefined): Map<string, string> =>
  new Map((pairsOf(text) ?? []).filter(isPair).map(([login, id]) => [login.toLowerCase(), id]));

/** 誤りのときは、対応の無い人と分けて記録する（設定を直す手がかり） */
export const slackUsersBroken = (text: string | undefined): boolean =>
  text ? !pairsOf(text)?.every(isPair) : false;

/** テスト送信の終わり方。Slack が断ったときは、Slack の誤りの名前がそのまま入る */
export type SlackTestResult =
  | "sent"
  | "paused"
  | "no-token"
  | "no-target"
  | "bad-slack-users"
  | "unreachable";
