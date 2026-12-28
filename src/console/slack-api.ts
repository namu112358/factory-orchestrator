import {
  removeConnection,
  sealKeyOf,
  type Stored,
  storeConnection,
  storedConnection,
} from "./connection-store.ts";
import { parseFacts } from "./core/modes.ts";
import { isAdmin } from "./core/ports-input.ts";
import {
  missingScopes,
  parseSlackAuth,
  parseSlackInput,
  type SlackAuth,
  slackAppUrl,
} from "./core/slack-app.ts";
import { type ApiAnswer, keyOf, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";
import { originOf } from "./worker-url.ts";

/**
 * Slack の App のトークンを登録する API（docs/design/console.md の「連携」）。
 * アカウントの全部のリポジトリの知らせに使うので、変えられるのは管理する人（CONSOLE_ADMINS）だけ
 */
const AUTH_TEST_URL = "https://slack.com/api/auth.test";
const CHECK_TIMEOUT_MS = 10_000;

const ADMIN_ONLY = refuse(403, "Slack の設定を変えられるのは、管理する人だけです");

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
        admin: isAdmin(env.CONSOLE_ADMINS, who.login),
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

function readAnswer(auth: SlackAuth | null, missing: string[]): Identity | { refused: ApiAnswer } {
  if (auth === null || (!auth.ok && TROUBLE.has(auth.error))) {
    const error = "Slack でトークンを確かめられませんでした。時間をおいてやり直してください";
    return { refused: refuse(502, error) };
  }
  if (!auth.ok) {
    return { refused: refuse(400, `Slack が、このトークンを断りました（${auth.error}）`) };
  }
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

export async function connectSlack(
  env: PortsEnv,
  who: Session,
  account: string,
  given: Given,
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) return ADMIN_ONLY;
  const input = parseSlackInput(given.body);
  if (input === null) return refuse(400, "トークンか Signing Secret の形が合いません");
  return await whenReady(async () => {
    const key = await sealKeyOf(env, account);
    if ("refused" in key) return key.refused;
    const slack = await askSlack(input.bot_token, given.fetch);
    if ("refused" in slack) return slack.refused;
    return storeConnection(
      env,
      { account, service: "slack", by: who.login.toLowerCase(), now: given.now },
      {
        key,
        secret: { botToken: input.bot_token, signingSecret: input.signing_secret },
        shown: slack,
      },
    );
  });
}

export async function disconnectSlack(
  env: PortsEnv,
  who: Session,
  account: string,
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) return ADMIN_ONLY;
  return await whenReady(() => removeConnection(env, account, "slack"));
}
