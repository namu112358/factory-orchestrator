/**
 * 配りの値のうち、置かなくても Cloudflare の API から引けるもの（Worker の URL・D1 の ID）の決め方。
 * 呼ぶのは scripts/render-wrangler-config.ts だけ。答えの中身は、誤りの文にもログにも出さない（HTTP の番号だけ）。
 */
import { appendFileSync } from "node:fs";

/** `D1_DATABASE_NAME` が無いときの D1 の名前（docs/runbooks/deploy.md の「名前の決め方」） */
export const DEFAULT_D1_NAME = "factory-records";

/** 引くもの。名前が無い方は引かない（置いた値がある） */
export type Wanted = { accountId: string; workerName?: string; databaseName?: string };

export type Derived = { workerPublicUrl?: string; d1DatabaseId?: string };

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

/** 止めた理由のまとめ（`GITHUB_STEP_SUMMARY` に足す） */
const lookupSummary = (errors: readonly string[]): string =>
  [
    "## Cloudflare から引く値",
    "**置いていない値を Cloudflare から引けなかった。当てずに止めた。**（docs/runbooks/deploy.md の「配りの値」）",
    "",
    ...errors.map((e) => `- ${e}`),
    "",
  ].join("\n");

/** Cloudflare の API を読む口（GET だけ）。答えの本文は返すだけで、どこにも出さない */
const cloudflareGet =
  (token: string): Get =>
  async (path) => {
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30_000),
      });
      const body: unknown = await res.json().catch(() => undefined);
      return { status: res.status, body };
    } catch {
      return { status: 0, body: undefined };
    }
  };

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
