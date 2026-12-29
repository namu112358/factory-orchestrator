import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { accountPath, request } from "./api.ts";

/** 「連携」の画面の API（docs/design/console.md の「連携」） */

const slackSchema = v.object({
  admin: v.boolean(),
  ready: v.boolean(),
  /** 今の設定の出どころ（この画面での登録・本体の Worker の環境の値・無し） */
  source: v.picklist(["stored", "env", "none"]),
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

export const slackQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "slack"],
    queryFn: async () => v.parse(slackSchema, await request(accountPath(account, "slack"))),
  });

type SlackInput = { bot_token: string; signing_secret: string };

export const connectSlack = (account: string, body: SlackInput): Promise<unknown> =>
  request(accountPath(account, "slack"), { method: "PUT", body });

export const disconnectSlack = (account: string): Promise<unknown> =>
  request(accountPath(account, "slack"), { method: "DELETE", body: {} });
