import { factsOf } from "./ask-worker.ts";
import { sealKeyOf, storeConnection } from "./connection-store.ts";
import { connecting, disconnecting, type Given, showConnection } from "./connections.ts";
import {
  missingScopes,
  parseSlackAuth,
  parseSlackInput,
  type SlackAuth,
  slackAppUrl,
} from "./core/slack-app.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";
import { originOf } from "./worker-url.ts";

/**
 * Slack の App のトークンを登録する API（docs/design/console.md の「連携」）。
 * 変えられるのは、アカウントを管理する人と、台帳のどれかのリポジトリの Admin
 */
const AUTH_TEST_URL = "https://slack.com/api/auth.test";
const CHECK_TIMEOUT_MS = 10_000;

export const showSlack = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  whenReady(async () => {
    const facts = await factsOf(env, account);
    const placed = facts?.slack_env ?? null;
    const workerUrl = originOf(facts?.url ?? "");
    return {
      status: 200,
      body: {
        ...(await showConnection(env, who, { account, service: "slack", placed })),
        create_url: workerUrl === null ? null : slackAppUrl(account, workerUrl),
      },
    };
  });

type Identity = { team: string; bot: string };

/** 一時の失敗を、トークンの誤りと言わない */
const TROUBLE = new Set(["ratelimited", "internal_error", "fatal_error", "service_unavailable"]);

const NOT_CHECKED = refuse(
  502,
  "Slack でトークンを確かめられませんでした。時間をおいてやり直してください",
);

const refusalOf = (error: string): ApiAnswer =>
  TROUBLE.has(error) ? NOT_CHECKED : refuse(400, `Slack が、このトークンを断りました（${error}）`);

function readAnswer(auth: SlackAuth | null, missing: string[]): Identity | { refused: ApiAnswer } {
  if (auth === null) return { refused: NOT_CHECKED };
  if (!auth.ok) return { refused: refusalOf(auth.error) };
  return missing.length === 0
    ? { team: auth.team, bot: auth.user }
    : { refused: refuse(400, `Slack の App に権限が足りません（${missing.join("・")}）`) };
}

/** トークンが通るかと権限を、何も送らない auth.test で確かめる */
async function askSlack(token: string, fetcher: typeof fetch) {
  try {
    const response = await fetcher(AUTH_TEST_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    const missing = missingScopes(response.headers.get("x-oauth-scopes"));
    return readAnswer(parseSlackAuth(await response.json()), missing);
  } catch {
    return readAnswer(null, []);
  }
}

async function register(
  env: PortsEnv,
  at: { account: string; by: string; now: number },
  { body, fetch: fetcher }: Given,
): Promise<ApiAnswer> {
  const input = parseSlackInput(body);
  if (input === null) return refuse(400, "トークンか Signing Secret の形が合いません");
  const key = await sealKeyOf(env, at.account);
  if ("refused" in key) return key.refused;
  const slack = await askSlack(input.bot_token, fetcher);
  if ("refused" in slack) return slack.refused;
  const secret = { botToken: input.bot_token, signingSecret: input.signing_secret };
  return storeConnection(env, { ...at, service: "slack" }, { key, secret, shown: slack });
}

export const connectSlack = connecting(register);

export const disconnectSlack = disconnecting("slack");
