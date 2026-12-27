import { GITHUB_API_VERSION } from "../github/api.ts";
import { type CreatedApp, listApps, storeApp, storedSlug, workerKeyOf } from "./app-store.ts";
import { accountName, appManifest, createUrl, createWarnings } from "./core/manifest.ts";
import { parseFacts } from "./core/modes.ts";
import { isAdmin } from "./core/ports-input.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import { cookieOf, type Session, setCookie } from "./session.ts";

/**
 * GitHub App を、App Manifest で作る（docs/design/console.md の「GitHub App を作る」）。
 * 作れるのは、管理する人だけ。画面が manifest を持って GitHub の作成の画面へ送り、人が「作成」を押すと、GitHub が
 * 一度きりの code を付けて戻す。その code を、App の ID・秘密鍵・Webhook の秘密の値に換えて、暗号にして D1 に置く
 */
type AppEnv = PortsEnv & { GITHUB_API_URL?: string; GITHUB_WEB_URL?: string };

export const APP_STATE_COOKIE = "__Host-factory-console-app";
const STATE_MAX_AGE_SECONDS = 600;
const TIMEOUT_MS = 10_000;

const webUrl = (env: AppEnv): string => (env.GITHUB_WEB_URL ?? "").trim() || "https://github.com";
const apiUrl = (env: AppEnv): string =>
  (env.GITHUB_API_URL ?? "").trim() || "https://api.github.com";

/** https の、パスの無い URL だけ（Webhook と戻り先を、オーケストレーターと管理画面の Worker の外へ向けさせない） */
function originOf(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.username === "" && url.password === ""
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

const refuse = (status: number, error: string): ApiAnswer => ({ status, body: { error } });

/** 本体の Worker が置いた様子から、Webhook の送り先（本体の Worker の URL）と、App を持って動いているかを読む */
async function workerOf(
  env: AppEnv,
  account: string,
): Promise<{ url: string | null; app: boolean }> {
  const row = await env.DB.prepare("SELECT facts FROM worker_status WHERE account = ?")
    .bind(account)
    .first<{ facts: string }>();
  const facts = parseFacts(row?.facts);
  return { url: originOf(facts?.url ?? ""), app: facts?.app ?? false };
}

/** もう App があるアカウントに、確かめなしに作らせない。表がまだ無い D1 では投げる */
async function unconfirmed(
  env: AppEnv,
  at: { account: string; workerApp: boolean; confirmed: boolean },
): Promise<ApiAnswer | null> {
  const stored = await storedSlug(env, at.account);
  const warnings = at.confirmed ? [] : createWarnings({ stored, workerApp: at.workerApp });
  return warnings.length === 0
    ? null
    : { status: 409, body: { error: "GitHub App を作る前に確かめてください", warnings } };
}

/**
 * 作れるなら Webhook の送り先、作れなければその答え。GitHub に App ができて一度きりの code を使った後で置けないと、
 * 秘密鍵を二度と受け取れないので、置き場（表）を読めることも、送る前に確かめる
 */
async function placeOf(
  env: AppEnv,
  account: string,
  confirmed: boolean,
): Promise<ApiAnswer | { workerUrl: string }> {
  const { url: workerUrl, app: workerApp } = await workerOf(env, account);
  if (workerUrl === null || (await workerKeyOf(env, account)) === null) {
    return refuse(409, "そのアカウントの本体の Worker が、まだ公開鍵と URL を置いていません");
  }
  try {
    return (await unconfirmed(env, { account, workerApp, confirmed })) ?? { workerUrl };
  } catch (error) {
    console.error("GitHub App を置く表を読めませんでした", error);
    return refuse(
      503,
      "GitHub App を置く表を読めませんでした。マイグレーションを当ててから、やり直してください",
    );
  }
}

export async function listCreated(env: AppEnv, who: Session): Promise<ApiAnswer> {
  const admin = isAdmin(env.CONSOLE_ADMINS, who.login);
  return { status: 200, body: { admin, apps: admin ? await listApps(env) : [] } };
}

/**
 * 作成の画面へ送る中身を返す。アカウントは、まだ App を入れていない（ログインした人の「入れるアカウント」に無い）ので、
 * 名前で受ける。そのアカウントに App を作れるかは、GitHub が確かめる（持ち主か、App を管理できる人だけ）
 */
export async function startApp(
  env: AppEnv,
  who: Session,
  given: { body: unknown; consoleUrl: string },
): Promise<ApiAnswer & { cookie?: string }> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return refuse(403, "GitHub App を作れるのは、管理する人だけです");
  }
  const body = (given.body ?? {}) as { account?: unknown; personal?: unknown; confirmed?: unknown };
  const account = accountName(body.account);
  const consoleUrl = originOf(given.consoleUrl);
  if (account === null || consoleUrl === null)
    return refuse(400, "GitHub のアカウントの名前の形が合いません");
  const place = await placeOf(env, account, body.confirmed === true);
  if ("status" in place) return place;
  const nonce = crypto.getRandomValues(new Uint8Array(24)).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
  const state = `${nonce}.${account}`;
  return {
    status: 200,
    body: {
      action: createUrl(webUrl(env), { account, personal: body.personal === true, state }),
      manifest: JSON.stringify(appManifest({ account, workerUrl: place.workerUrl, consoleUrl })),
    },
    cookie: setCookie(APP_STATE_COOKIE, state, STATE_MAX_AGE_SECONDS),
  };
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function createdOf(body: unknown): (CreatedApp & { owner: string }) | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  const owner = (b["owner"] ?? {}) as Record<string, unknown>;
  const app = {
    id: typeof b["id"] === "number" ? b["id"] : 0,
    slug: text(b["slug"]),
    pem: text(b["pem"]),
    webhookSecret: text(b["webhook_secret"]),
    clientId: text(b["client_id"]),
    clientSecret: text(b["client_secret"]),
    owner: text(owner["login"]).toLowerCase(),
  };
  const complete = app.id > 0 && Object.values(app).every((value) => value !== "");
  return complete ? app : null;
}

async function convert(env: AppEnv, code: string, fetcher: typeof fetch) {
  const url = `${apiUrl(env)}/app-manifests/${encodeURIComponent(code)}/conversions`;
  const response = await fetcher(url, {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": GITHUB_API_VERSION,
      "user-agent": "factory-console",
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: "manual",
  });
  return response.ok ? createdOf(await response.json()) : null;
}

type Finish = { who: Session; sessionKey: string; fetch: typeof fetch; now: number };
type Problem = { status: number; error: string };

/** 戻りの要求が持つ code と、始めたときに選んだアカウント。受けられなければ、その理由 */
function askedOf(
  request: Request,
  env: AppEnv,
  who: Session,
): Problem | { code: string; account: string } {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return { status: 403, error: "GitHub App を作れるのは、管理する人だけです" };
  }
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  const account = accountName(state.split(".")[1]);
  // 始めたブラウザと同じか（ほかの人が作った App の code を、踏ませない）
  return code === "" || account === null || state !== cookieOf(request, APP_STATE_COOKIE)
    ? { status: 400, error: "GitHub App の作成を、画面からやり直してください" }
    : { code, account };
}

/** GitHub から戻った code を、App の値に換えて置く。答えは、画面に出す文か、入れる画面の URL */
export async function finishApp(
  request: Request,
  env: AppEnv,
  d: Finish,
): Promise<Problem | { install: string }> {
  const asked = askedOf(request, env, d.who);
  if ("error" in asked) return asked;
  const app = await convert(env, asked.code, d.fetch).catch(() => null);
  // 作成の画面で、別のアカウントに作り替えられる。選んだアカウントの App だけを置く
  if (app === null || app.owner !== asked.account) {
    return app === null
      ? { status: 502, error: "GitHub から App の値を受け取れませんでした" }
      : {
          status: 409,
          error:
            "選んだアカウントと違うアカウントに App ができました。GitHub で消して、やり直してください",
        };
  }
  const by = d.who.login.toLowerCase();
  const place = { account: asked.account, by, now: d.now, sessionKey: d.sessionKey };
  return (await storeApp(env, place, app))
    ? { install: `${webUrl(env)}/apps/${app.slug}/installations/new` }
    : { status: 409, error: "本体の Worker の公開鍵が無いので、App の値を置けませんでした" };
}
