import * as v from "valibot";

import { login } from "../../flow/core/person.ts";
import { record } from "../../flow/core/schema.ts";
import { SLACK_CHANNEL, SLACK_USER, type SlackTestResult } from "../../flow/core/slack-target.ts";
import { parseSettings } from "../../repository/core/registry.ts";

/** 管理画面で登録する Slack の宛先（docs/design/console.md の「連携」） */

const loginName = v.pipe(
  v.string(),
  v.trim(),
  v.check((name) => login(name) !== null),
  v.toLowerCase(),
);
const idOf = (shape: RegExp) => v.pipe(v.string(), v.trim(), v.maxLength(50), v.regex(shape));

/** slack_id が null なら、登録を消す */
const userSchema = record({ login: loginName, slack_id: v.nullable(idOf(SLACK_USER)) });
export type SlackUserChange = v.InferOutput<typeof userSchema>;

/** channel が null なら、設定を消す。shown: 画面に出ていた、今の値 */
const channelSchema = record({
  repository: v.string(),
  channel: v.nullable(idOf(SLACK_CHANNEL)),
  shown: v.nullable(v.string()),
});
export type SlackChannelChange = v.InferOutput<typeof channelSchema>;

/** repository が null なら、頼んだ人への DM */
const testSchema = record({ repository: v.nullable(v.string()) });

const reader =
  <S extends v.GenericSchema>(schema: S) =>
  (body: unknown): v.InferOutput<S> | null => {
    const read = v.safeParse(schema, body);
    return read.success ? read.output : null;
  };

export const parseSlackUserChange = reader(userSchema);
export const parseSlackChannelChange = reader(channelSchema);
export const parseSlackTest = reader(testSchema);

export function savedChannel(settings: string): { channel: string | null; malformed: boolean } {
  const read = parseSettings(settings);
  return { channel: read.settings["SLACK_DIGEST_CHANNEL"] ?? null, malformed: read.malformed };
}

const NO_ANSWER = "本体の Worker から結果が届きませんでした。時間をおいてやり直してください";

const PROBLEMS: Readonly<Record<string, string>> = {
  paused: "動かし方が「停止」なので、送れません",
  "no-token": "Slack のトークンがまだありません。登録した直後なら、1 分ほど待ってください",
  "no-target": "宛先がまだありません。登録した直後なら、1 分ほど待ってください",
  "bad-slack-users":
    "配るときに置いた SLACK_USERS の形が合わないので、DM は 1 通も送られません。直して配るか、ここで 1 人でも登録してください",
  unreachable: "Slack に届きませんでした。時間をおいてやり直してください",
  not_in_channel:
    "App がチャンネルに入っていません。チャンネルで /invite @App の名前 を送ってください",
  channel_not_found:
    "宛先が見つかりません。ID を確かめてください。非公開のチャンネルなら、先に App を招いてください",
  is_archived: "このチャンネルは、アーカイブされています",
  queued: NO_ANSWER,
  running: NO_ANSWER,
} satisfies Partial<Record<SlackTestResult, string>> & Record<string, string>;

export const slackTestProblem = (result: string | undefined): string =>
  result === undefined
    ? NO_ANSWER
    : ((Object.hasOwn(PROBLEMS, result) ? PROBLEMS[result] : undefined) ??
      `Slack が断りました（${result}）`);
