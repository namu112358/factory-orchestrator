import {
  removeConnection,
  sealKeyOf,
  type Stored,
  storeConnection,
  storedConnection,
} from "./connection-store.ts";
import { parseFacts } from "./core/modes.ts";
import {
  missingScopes,
  parseSlackAuth,
  parseSlackInput,
  type SlackAuth,
  slackAppUrl,
} from "./core/slack-app.ts";
import { managesAccount } from "./managers.ts";
import { type ApiAnswer, keyOf, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";
import { originOf } from "./worker-url.ts";

/**
 * Slack の App のトークンを登録する API（docs/design/console.md の「連携」）。
 * 変えられるのは、アカウントを管理する人と、台帳のどれかのリポジトリの Admin
 */
const AUTH_TEST_URL = "https://slack.com/api/auth.test";
const CHECK_TIMEOUT_MS = 10_000;

const NOT_ALLOWED = refuse(403, "Slack の設定を変えられるのは、リポジトリを管理する人だけです");

/** 変えてよい人のときだけ、変える */
const whenAllowed = (
  env: PortsEnv,
  who: Session,
  account: string,
  run: () => Promise<ApiAnswer>,
): Promise<ApiAnswer> =>
  whenReady(async () => ((await managesAccount(env, who, account)) ? run() : NOT_ALLOWED));

async function factsOf(env: PortsEnv, account: string) {
  const row = await env.DB.prepare("SELECT facts FROM worker_status WHERE account = ?")
    .bind(account)
    .first<{ facts: string }>();
  return parseFacts(row?.facts);
}

/** 登録が無ければ、本体の Worker が環境の値で動いているかを出す */
const sourceOf = (stored: Stored | null, placed: boolean): "stored" | "env" | "none" => {
  if (stored !== null) return "stored";
  return placed ? "env" : "none";
};

export const showSlack = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  whenReady(async () => {
    const own = await keyOf(env, account);
    const facts = await factsOf(env, account);
    const stored = await storedConnection(env, account, { service: "slack", keyId: own?.keyId });
    const workerUrl = originOf(facts?.url ?? "");
    return {
      status: 200,
      body: {
        admin: await managesAccount(env, who, account),
        ready: own !== null,
        source: sourceOf(stored, facts?.slack_env ?? false),
        stored,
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

type Given = { body: unknown; now: number; fetch: typeof fetch };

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

export const connectSlack = (
  env: PortsEnv,
  who: Session,
  account: string,
  given: Given,
): Promise<ApiAnswer> =>
  whenAllowed(env, who, account, () =>
    register(env, { account, by: who.login.toLowerCase(), now: given.now }, given),
  );

export const disconnectSlack = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  whenAllowed(env, who, account, () => removeConnection(env, account, "slack"));
