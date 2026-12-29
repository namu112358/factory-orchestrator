import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { type Account, accountPath, admin, request } from "./api.ts";

/** 「連携」の画面の API（docs/design/console.md の「連携」） */

const connectionOf = <const S extends v.GenericSchema>(shown: S) => ({
  admin: v.boolean(),
  ready: v.boolean(),
  /** 今の設定の出どころ（この画面での登録・本体の Worker の環境の値・無し・本体の Worker がまだ伝えていない） */
  source: v.picklist(["stored", "env", "none", "unknown"]),
  stored: v.nullable(
    v.object({ current: v.boolean(), shown, updated_at: v.number(), updated_by: v.string() }),
  ),
});

const slackSchema = v.object({
  ...connectionOf(v.object({ team: v.string(), bot: v.string() })),
  /** 設定を入れ済みの、Slack の App の作成の画面 */
  create_url: v.nullable(v.string()),
});
export type Slack = v.InferOutput<typeof slackSchema>;

/** metrics_ok: メトリクスも受け取られたか */
const metricsOk = { metrics_ok: v.boolean() };

const axiomSchema = v.object(
  connectionOf(
    v.object({
      domain: v.string(),
      logs: v.string(),
      traces: v.string(),
      metrics: v.string(),
      ...metricsOk,
    }),
  ),
);
export type Axiom = v.InferOutput<typeof axiomSchema>;

/** どのサービスにも共通の部分 */
export type Connection = Pick<Axiom, "admin" | "source"> & {
  stored: Pick<NonNullable<Axiom["stored"]>, "current" | "updated_at" | "updated_by"> | null;
};

const slackUsersSchema = v.object({
  login: v.string(),
  /** ほかの人の宛先も変えられるか */
  admin: v.boolean(),
  /** 配るときに置いた対応の形が合わず、DM が止まっているか */
  broken: v.boolean(),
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

export const axiomQuery = (account: Account) =>
  queryOptions({
    queryKey: ["account", account, "axiom"],
    queryFn: async () => v.parse(axiomSchema, await request(accountPath(account, "axiom"))),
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

export type AxiomInput = Record<"token" | "domain" | "logs" | "traces" | "metrics", string>;

export const connectAxiom = (account: Account, body: AxiomInput): Promise<unknown> =>
  request(accountPath(account, "axiom"), { method: "PUT", body });

/** 登録したトークンで、1 件ずつ書いてみる */
export const testAxiom = async (account: Account) =>
  v.parse(
    v.object(metricsOk),
    await request(accountPath(account, "axiom"), { method: "POST", body: {} }),
  );

export const disconnect = (account: Account, service: "slack" | "axiom"): Promise<unknown> =>
  request(accountPath(account, service), { method: "DELETE", body: {} });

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
