import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { type Account, accountPath, admin, request } from "./api.ts";

/** 「連携」の画面の API（docs/design/console.md の「連携」） */

const slackSchema = v.object({
  admin: v.boolean(),
  ready: v.boolean(),
  /** 今の設定の出どころ（この画面での登録・本体の Worker の環境の値・無し・本体の Worker がまだ伝えていない） */
  source: v.picklist(["stored", "env", "none", "unknown"]),
  stored: v.nullable(
    v.object({
      current: v.boolean(),
      shown: v.object({ team: v.string(), bot: v.string() }),
      updated_at: v.number(),
      updated_by: v.string(),
    }),
  ),
  /** 設定を入れ済みの、Slack の App の作成の画面 */
  create_url: v.nullable(v.string()),
});
export type Slack = v.InferOutput<typeof slackSchema>;

const slackUsersSchema = v.object({
  login: v.string(),
  /** ほかの人の宛先も変えられるか */
  admin: v.boolean(),
  /** 変えられない人には、自分の分だけ */
  users: v.array(
    v.object({
      login: v.string(),
      slack_id: v.string(),
      updated_by: v.string(),
      updated_at: v.number(),
    }),
  ),
  /** 配るときに置いた対応のうち、登録の無い人の分 */
  placed: v.array(v.object({ login: v.string(), slack_id: v.string() })),
});

const slackChannelsSchema = v.object({
  repositories: v.array(
    v.object({ repository: v.string(), admin, channel: v.nullable(v.string()) }),
  ),
});

export const slackQuery = (account: Account) =>
  queryOptions({
    queryKey: ["account", account, "slack"],
    queryFn: async () => v.parse(slackSchema, await request(accountPath(account, "slack"))),
  });

export const slackUsersQuery = (account: Account) =>
  queryOptions({
    queryKey: ["account", account, "slack-users"],
    queryFn: async () =>
      v.parse(slackUsersSchema, await request(accountPath(account, "slack-users"))),
  });

export const slackChannelsQuery = (account: Account) =>
  queryOptions({
    queryKey: ["account", account, "slack-channels"],
    queryFn: async () =>
      v.parse(slackChannelsSchema, await request(accountPath(account, "slack-channels"))),
  });

type SlackInput = { bot_token: string; signing_secret: string };

export const connectSlack = (account: Account, body: SlackInput): Promise<unknown> =>
  request(accountPath(account, "slack"), { method: "PUT", body });

export const disconnectSlack = (account: Account): Promise<unknown> =>
  request(accountPath(account, "slack"), { method: "DELETE", body: {} });

/** slack_id が null なら、登録を消す */
export const saveSlackUser = (
  account: Account,
  body: { login: string; slack_id: string | null },
): Promise<unknown> => request(accountPath(account, "slack-users"), { method: "PUT", body });

/** channel が null なら、設定を消す。shown: 画面に出ていた、今の値 */
export const saveSlackChannel = (
  account: Account,
  body: { repository: string; channel: string | null; shown: string | null },
): Promise<unknown> => request(accountPath(account, "slack-channels"), { method: "PUT", body });

/** repository が null なら、自分への DM */
export const testSlack = (account: Account, repository: string | null): Promise<unknown> =>
  request(accountPath(account, "slack-tests"), { method: "POST", body: { repository } });
