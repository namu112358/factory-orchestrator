/**
 * 配った物（Worker・キュー・D1）に、Cloudflare のタグを付ける（docs/runbooks/deploy.md の「名前の決め方」）。
 * 配りの最後に流す。タグは無くても動くので、付けられなくても配りは止めず、理由をまとめに出す（いつも 0 で終わる）。
 * 答えの中身は、まとめにもログにも出さない（HTTP の番号だけ）。
 */
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

import type { Answer } from "./deploy-lookups.ts";

export const MANAGED_BY = "factory-orchestrator";
const REPOSITORY_KEY = "target-repository";

type Tags = Record<string, string>;
type ResourceType = "worker" | "queue" | "d1_database";

/** `id` が無いのはキュー（名前から ID を引く）。`drop` は、前の配りが付けていても外す鍵 */
export type Target = { type: ResourceType; name: string; id?: string; tags: Tags; drop?: string[] };

export type Call = (method: "GET" | "PUT", path: string, body?: unknown) => Promise<Answer>;

export type Outcome = { tagged: string[]; failed: string[] };

const D1_BINDING = "DB";
const PAGE = 100;
/** キューの一覧をめくる上限（アカウントのキューは 1 万まで） */
const MAX_PAGES = 100;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const resultOf = (body: unknown): unknown => (isObject(body) ? body["result"] : undefined);

const text = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;

const namesOf = (list: unknown, key: string): string[] =>
  Array.isArray(list)
    ? list.flatMap((q) => {
        const name = isObject(q) ? text(q[key]) : undefined;
        return name === undefined ? [] : [name];
      })
    : [];

/**
 * 配りの設定のファイルから、タグを付ける物を決める。
 * D1 は同じアカウントの Worker が共有するので、見るリポジトリは付けない
 */
export const targetsOf = (config: unknown): Target[] => {
  if (!isObject(config)) return [];
  const vars = config["vars"];
  const repository = isObject(vars) ? text(vars["GITHUB_REPOSITORY"]) : undefined;
  const shared: Tags = { "managed-by": MANAGED_BY };
  // 見るリポジトリを空にした Worker に、前のリポジトリのタグを残さない
  const own: Pick<Target, "tags" | "drop"> =
    repository === undefined
      ? { tags: shared, drop: [REPOSITORY_KEY] }
      : { tags: { ...shared, [REPOSITORY_KEY]: repository } };
  const out: Target[] = [];
  const worker = text(config["name"]);
  if (worker !== undefined) out.push({ type: "worker", name: worker, id: worker, ...own });
  const queues = config["queues"];
  const queueNames = isObject(queues)
    ? [...namesOf(queues["producers"], "queue"), ...namesOf(queues["consumers"], "queue")]
    : [];
  for (const name of new Set(queueNames)) out.push({ type: "queue", name, ...own });
  const databases = config["d1_databases"];
  const d1 = Array.isArray(databases)
    ? databases.find((d) => isObject(d) && d["binding"] === D1_BINDING)
    : undefined;
  const d1Id = isObject(d1) ? text(d1["database_id"]) : undefined;
  if (isObject(d1) && d1Id !== undefined)
    out.push({
      type: "d1_database",
      name: text(d1["database_name"]) ?? "D1",
      id: d1Id,
      tags: shared,
    });
  return out;
};

const refusal = (status: number): string => {
  if (status === 0) return "Cloudflare の API に届かない";
  if (status === 401 || status === 403)
    return `API トークンで書けない（HTTP ${status}）。Tag の編集の権限があるかを見る`;
  return `HTTP ${status}`;
};

/** 一覧の 1 ページから、キューの名前と ID の組を取り出す。どちらかが読めない要素は飛ばす */
const queueEntriesOf = (list: readonly unknown[]): [name: string, id: string][] =>
  list.flatMap((q) => {
    if (!isObject(q)) return [];
    const name = text(q["queue_name"]);
    const id = text(q["queue_id"]);
    return name === undefined || id === undefined ? [] : [[name, id]];
  });

/** キューの名前 → ID。読めなければ理由 */
const queueIds = async (
  account: string,
  call: Call,
): Promise<{ ids: Map<string, string>; reason?: string }> => {
  const ids = new Map<string, string>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const answer = await call("GET", `${account}/queues?per_page=${PAGE}&page=${page}`);
    if (answer.status !== 200) return { ids, reason: refusal(answer.status) };
    const result = resultOf(answer.body);
    if (!Array.isArray(result)) return { ids, reason: "キューの一覧の答えを読めない" };
    for (const [name, id] of queueEntriesOf(result)) ids.set(name, id);
    // 飛ばした要素があっても次のページを読むように、取り出した組の数では決めない
    if (result.length < PAGE) break;
  }
  return { ids };
};

const stringTags = (v: unknown): Tags | undefined => {
  if (!isObject(v)) return undefined;
  const out: Tags = {};
  for (const [k, value] of Object.entries(v)) if (typeof value === "string") out[k] = value;
  return out;
};

/** PUT はその物のタグを全部置き替えるので、今のタグを読んで、この仕組みのタグだけを足して書き戻す。うまくいけば undefined */
const tagOne = async (
  account: string,
  target: { type: ResourceType; id: string; tags: Tags; drop?: string[] },
  call: Call,
): Promise<string | undefined> => {
  const query = new URLSearchParams({ resource_type: target.type, resource_id: target.id });
  const now = await call("GET", `${account}/tags?${query}`);
  if (now.status !== 200) return refusal(now.status);
  const result = resultOf(now.body);
  const current = stringTags(isObject(result) ? result["tags"] : undefined);
  if (current === undefined) return "今のタグの答えを読めない";
  const drop = target.drop ?? [];
  const kept = Object.fromEntries(Object.entries(current).filter(([k]) => !drop.includes(k)));
  const next: Tags = { ...kept, ...target.tags };
  const same =
    Object.keys(next).length === Object.keys(current).length &&
    Object.entries(next).every(([k, v]) => current[k] === v);
  if (same) return undefined;
  const put = await call("PUT", `${account}/tags`, {
    resource_type: target.type,
    resource_id: target.id,
    tags: next,
  });
  return put.status === 200 ? undefined : refusal(put.status);
};

export const tagAll = async (
  accountId: string,
  targets: readonly Target[],
  call: Call,
): Promise<Outcome> => {
  const account = `/accounts/${accountId}`;
  const out: Outcome = { tagged: [], failed: [] };
  const queues = targets.some((t) => t.id === undefined)
    ? await queueIds(account, call)
    : { ids: new Map<string, string>() };
  for (const target of targets) {
    const id = target.id ?? queues.ids.get(target.name);
    const reason =
      id === undefined
        ? (queues.reason ?? "その名前のキューがアカウントに無い")
        : await tagOne(account, { ...target, id }, call);
    if (reason === undefined) out.tagged.push(target.name);
    else out.failed.push(`${target.name}: ${reason}`);
  }
  return out;
};

export const tagSummary = (outcome: Outcome): string =>
  [
    "## Cloudflare のタグ",
    outcome.failed.length === 0
      ? `${outcome.tagged.length} つの物にタグが付いている。`
      : `**タグを付けられない物があった（配りは済んでいる）。** 付いた物は ${outcome.tagged.length} つ（docs/runbooks/deploy.md の「名前の決め方」）。`,
    "",
    ...outcome.failed.map((f) => `- ${f}`),
    "",
  ].join("\n");

const cloudflareCall =
  (token: string): Call =>
  async (method, path, body) => {
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
      const answer: unknown = await res.json().catch(() => undefined);
      return { status: res.status, body: answer };
    } catch {
      return { status: 0, body: undefined };
    }
  };

/** 引数で今のディレクトリの外のファイルを読ませない（配りの設定のファイルは作業の木の中に作る） */
const insideCwd = (path: string): string => {
  const resolved = realpathSync(path);
  const base = realpathSync(process.cwd());
  if (resolved !== base && !resolved.startsWith(base + sep))
    throw new Error(`今のディレクトリの外: ${path}`);
  return resolved;
};

/** 配りの設定のファイルは、頭の 1 行がコメント。読めない・今のディレクトリの外なら undefined */
export const readConfig = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(insideCwd(path), "utf8").split("\n").slice(1).join("\n"));
  } catch {
    return undefined;
  }
};

const run = (path: string | undefined, token: string): Promise<Outcome> => {
  const config = path === undefined ? undefined : readConfig(path);
  const accountId = isObject(config) ? text(config["account_id"]) : undefined;
  const targets = targetsOf(config);
  if (accountId === undefined || targets.length === 0)
    return Promise.resolve({ tagged: [], failed: ["配りの設定のファイルを読めない"] });
  if (token === "") return Promise.resolve({ tagged: [], failed: ["CLOUDFLARE_API_TOKEN が無い"] });
  return tagAll(accountId, targets, cloudflareCall(token));
};

const main = async (): Promise<void> => {
  const outcome = await run(process.argv[2], (process.env["CLOUDFLARE_API_TOKEN"] ?? "").trim());
  for (const f of outcome.failed) console.log(`::warning::タグを付けられない（${f}）`);
  console.log(`タグが付いている物: ${outcome.tagged.length}`);
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  if (summary !== undefined && summary !== "") appendFileSync(summary, tagSummary(outcome));
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename)
  await main();
