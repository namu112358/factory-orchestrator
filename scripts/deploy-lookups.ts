/**
 * 配りの値のうち、置かなくても外から引けるものの決め方。Cloudflare の API から Worker の URL・D1 の ID を、
 * GitHub の API から係の PR の作者の名前（PR を作る App の slug）を引く。
 * 呼ぶのは scripts/render-wrangler-config.ts だけ。答えの中身は、誤りの文にもログにも出さない（HTTP の番号だけ）。
 */
import { createSign } from "node:crypto";
import { appendFileSync } from "node:fs";

/** `D1_DATABASE_NAME` が無いときの D1 の名前（docs/runbooks/deploy.md の「名前の決め方」） */
export const DEFAULT_D1_NAME = "factory-records";

/** 引くもの。名前が無い方は引かない（置いた値がある） */
export type Wanted = { accountId: string; workerName?: string; databaseName?: string };

export type Derived = { workerPublicUrl?: string; d1DatabaseId?: string; prAuthor?: string };

/** 係の PR を作る App。`api` は GitHub の API の URL */
export type AppWanted = { appId: string; pem: string; api: string };

/** `status` が 0 のときは、API に届かなかった */
export type Answer = { status: number; body: unknown };
export type Get = (path: string) => Promise<Answer>;

type Found = { ok: true; value: string } | { ok: false; reason: string };

export type Lookup = {
  derived: Derived;
  /** ログに出る前に伏せる値（`::add-mask::`） */
  masks: string[];
  errors: string[];
};

/** 伏せ字の命令と URL に入れるので、形の合うものだけを受ける */
const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const resultOf = (body: unknown): unknown => (isObject(body) ? body["result"] : undefined);

/** 200 でない答えの理由。`permission` は、API トークンに要る権限の名前 */
const refusal = (status: number, permission: string): string => {
  if (status === 0) return "Cloudflare の API に届かない";
  if (status === 401 || status === 403)
    return `API トークンで読めない（HTTP ${status}）。${permission}の権限があるかを見る`;
  return `Cloudflare の API が HTTP ${status} を返した`;
};

export const workerUrl = (workerName: string, subdomain: string): string =>
  `https://${workerName}.${subdomain}.workers.dev`;

export const subdomainOf = (answer: Answer): Found => {
  if (answer.status === 404)
    return {
      ok: false,
      reason: "workers.dev のサブドメインがまだ無いか、アカウントの ID が違う（HTTP 404）",
    };
  if (answer.status !== 200)
    return { ok: false, reason: refusal(answer.status, "Workers Scripts の編集") };
  const result = resultOf(answer.body);
  const subdomain = isObject(result) ? result["subdomain"] : undefined;
  if (subdomain === undefined || subdomain === null || subdomain === "")
    return { ok: false, reason: "workers.dev のサブドメインがまだ無い" };
  if (typeof subdomain !== "string" || !SUBDOMAIN.test(subdomain))
    return { ok: false, reason: "サブドメインの答えを読めない" };
  return { ok: true, value: subdomain };
};

/** API の `name` は部分一致で探すので、名前の完全一致だけを数える */
export const databaseIdOf = (answer: Answer, name: string): Found => {
  if (answer.status !== 200) return { ok: false, reason: refusal(answer.status, "D1 の編集") };
  const result = resultOf(answer.body);
  if (!Array.isArray(result)) return { ok: false, reason: "D1 の一覧の答えを読めない" };
  const ids = result.filter((d) => isObject(d) && d["name"] === name).map((d) => d["uuid"]);
  if (ids.length === 0)
    return { ok: false, reason: "その名前の D1 がアカウントに無い（先に作る）" };
  if (ids.length > 1) return { ok: false, reason: "その名前の D1 が 2 つ以上ある" };
  const id = ids[0];
  if (typeof id !== "string" || !UUID.test(id))
    return { ok: false, reason: "D1 の一覧の答えを読めない" };
  return { ok: true, value: id };
};

/** 置いていない値を Cloudflare から引く。引けなければ、当て推量の値を作らずに理由を返す */
export const lookup = async (wanted: Wanted, get: Get): Promise<Lookup> => {
  const out: Lookup = { derived: {}, masks: [], errors: [] };
  const account = `/accounts/${wanted.accountId}`;
  if (wanted.workerName !== undefined) {
    const found = subdomainOf(await get(`${account}/workers/subdomain`));
    if (found.ok) {
      const url = workerUrl(wanted.workerName, found.value);
      out.derived.workerPublicUrl = url;
      // サブドメインだけを伏せると、同じ字（持ち主の名前など）がログのほかの所でも伏せられるので、ドメインの形で伏せる
      out.masks.push(new URL(url).host, `${found.value}.workers.dev`);
    } else
      out.errors.push(
        `Worker の URL を組み立てられない（${found.reason}）。独自ドメインなどで URL が決まっているなら WORKER_VAR_WORKER_PUBLIC_URL を置く`,
      );
  }
  if (wanted.databaseName !== undefined) {
    const query = new URLSearchParams({ name: wanted.databaseName });
    const found = databaseIdOf(await get(`${account}/d1/database?${query}`), wanted.databaseName);
    if (found.ok) {
      out.derived.d1DatabaseId = found.value;
      out.masks.push(found.value);
    } else
      out.errors.push(
        `D1 の ID を名前（D1_DATABASE_NAME。無ければ ${DEFAULT_D1_NAME}）から引けない（${found.reason}）。D1 の名前を確かめるか、D1_DATABASE_ID を置く`,
      );
  }
  return out;
};

/** GitHub の login に使える字だけを受ける（配る変数にそのまま入る） */
const SLUG = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u;

/** `GET /app` の答えから、App が作る PR の作者の名前（`<slug>[bot]`）を読む */
export const prAuthorOf = (answer: Answer): Found => {
  if (answer.status === 0) return { ok: false, reason: "GitHub の API に届かない" };
  if (answer.status === 401)
    return { ok: false, reason: "App の ID と秘密鍵が合わない（HTTP 401）" };
  if (answer.status !== 200)
    return { ok: false, reason: `GitHub の API が HTTP ${answer.status} を返した` };
  const slug = isObject(answer.body) ? answer.body["slug"] : undefined;
  if (typeof slug !== "string" || !SLUG.test(slug))
    return { ok: false, reason: "App の答えを読めない" };
  return { ok: true, value: `${slug}[bot]` };
};

const base64url = (value: string | Buffer): string => Buffer.from(value).toString("base64url");

/** App として呼ぶ JWT（RS256）。鍵を読めなければ undefined。期限は src/github/core/app-token.ts と同じ考え */
export const appJwt = (appId: string, pem: string, nowMs: number): string | undefined => {
  const now = Math.floor(nowMs / 1000);
  const input = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(
    JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }),
  )}`;
  try {
    const signature = createSign("RSA-SHA256")
      .update(input)
      .sign(pem.replaceAll(String.raw`\n`, "\n"));
    return `${input}.${base64url(signature)}`;
  } catch {
    return undefined;
  }
};

/** JSON を返す API を 1 回読む。答えの本文は返すだけで、どこにも出さない */
const getJson = async (url: string, headers: Record<string, string>): Promise<Answer> => {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
    const body: unknown = await res.json().catch(() => undefined);
    return { status: res.status, body };
  } catch {
    return { status: 0, body: undefined };
  }
};

const githubGet =
  (api: string, jwt: string): Get =>
  (path) =>
    getJson(`${api}${path}`, {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${jwt}`,
      "user-agent": "factory-deploy",
    });

const PR_AUTHOR = "ROUTINE_PR_AUTHOR";

/**
 * 係の PR の作者の名前を引く App（置いた名前が先）。PR を作る App は、`GITHUB_PR_APP_ID` が無ければ読み書きの App
 * （src/dispatch/core/open-pull.ts の prAppId・prAppKey と同じ選び方）。App の値がそろわなければ引かない（PR は係が作る）。
 * `read` は、環境の値を名前で読む（空は undefined）
 */
export const authorLookupFor = (
  read: (name: string) => string | undefined,
): AppWanted | undefined => {
  if (read(`WORKER_VAR_${PR_AUTHOR}`) !== undefined) return undefined;
  const own = read("WORKER_VAR_GITHUB_APP_ID");
  const appId = read("WORKER_VAR_GITHUB_PR_APP_ID") ?? own;
  const pem =
    (appId === own ? read("WORKER_SECRET_GITHUB_APP_PRIVATE_KEY") : undefined) ??
    read("WORKER_SECRET_GITHUB_PR_APP_PRIVATE_KEY");
  if (appId === undefined || pem === undefined) return undefined;
  return { appId, pem, api: read("WORKER_VAR_GITHUB_API_URL") ?? "https://api.github.com" };
};

/** 引いた作者の名前を、置いていないときだけ変数に入れる。答えは、差し込んだ値の名前 */
export const placePrAuthor = (
  vars: Record<string, string>,
  author: string | undefined,
): string[] => {
  if (vars[PR_AUTHOR] !== undefined || author === undefined) return [];
  vars[PR_AUTHOR] = author;
  return [`WORKER_VAR_${PR_AUTHOR}（GitHub App から引いた）`];
};

const AUTHOR_HINT = "作者の名前を WORKER_VAR_ROUTINE_PR_AUTHOR に置けば、引かない";

/**
 * 係の PR の作者の名前を、PR を作る App から引く。引けなければ、当てずに理由を `errors` に足す
 * （作者の名前が違うと、係は自分の PR を係の PR と見なさない）。`get` は試験で差し替える
 */
export const derivePrAuthor = async (
  wanted: AppWanted | undefined,
  errors: string[],
  get: Get | undefined = undefined,
): Promise<string | undefined> => {
  if (wanted === undefined) return undefined;
  const jwt = get === undefined ? appJwt(wanted.appId, wanted.pem, Date.now()) : "";
  if (jwt === undefined) {
    errors.push(`係の PR の作者の名前を引けない（App の秘密鍵を読めない）。${AUTHOR_HINT}`);
    return undefined;
  }
  const found = prAuthorOf(await (get ?? githubGet(wanted.api, jwt))("/app"));
  if (found.ok) return found.value;
  errors.push(`係の PR の作者の名前を引けない（${found.reason}）。${AUTHOR_HINT}`);
  return undefined;
};

/** 止めた理由のまとめ（`GITHUB_STEP_SUMMARY` に足す） */
const lookupSummary = (errors: readonly string[]): string =>
  [
    "## Cloudflare から引く値",
    "**置いていない値を Cloudflare から引けなかった。当てずに止めた。**（docs/runbooks/deploy.md の「配りの値」）",
    "",
    ...errors.map((e) => `- ${e}`),
    "",
  ].join("\n");

/** Cloudflare の API を読む口（GET だけ） */
const cloudflareGet =
  (token: string): Get =>
  (path) =>
    getJson(`https://api.cloudflare.com/client/v4${path}`, { Authorization: `Bearer ${token}` });

/**
 * 置いていない値を Cloudflare から引く。引いた値は、ほかの出力より先に伏せ、引けなかった理由は `errors` とまとめに足す。
 * `get` は試験で差し替える
 */
export const derive = async (
  wanted: Wanted | undefined,
  token: string | undefined,
  errors: string[],
  get: Get | undefined = undefined,
): Promise<Derived> => {
  if (wanted === undefined) return {};
  if (get === undefined && (token === undefined || token.trim() === "")) {
    errors.push("CLOUDFLARE_API_TOKEN が無いので、置いていない値を Cloudflare から引けない");
    return {};
  }
  const found = await lookup(wanted, get ?? cloudflareGet((token ?? "").trim()));
  if (process.env["GITHUB_ACTIONS"] === "true")
    for (const mask of found.masks) console.log(`::add-mask::${mask}`);
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  if (found.errors.length > 0 && summary !== undefined && summary !== "")
    appendFileSync(summary, lookupSummary(found.errors));
  errors.push(...found.errors);
  return found.derived;
};
