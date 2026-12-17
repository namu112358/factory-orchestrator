/**
 * 配りの設定のファイルを作る道具（Issue #322。手順は docs/deploy.md）。
 *
 *   node --experimental-strip-types scripts/render-wrangler-config.ts [--base wrangler.jsonc] [--out wrangler.deploy.local.jsonc]
 *
 * リポジトリの wrangler.jsonc を元に、環境変数で渡した本物の値（アカウントの ID・Worker の名前・D1・キュー・vars）を
 * 差し込んだ設定を、`.local.jsonc` で終わるファイル（.gitignore 済み。commit しない）に書く。値は出力しない（名前だけ）。
 * 差し込む値が欠けている・形が違う・仮の値のままのときは、書かずに誤りで止まる（終わりの値 1）。
 *
 * 決め方は純な関数（parseJsonc・renderConfig）に置き、test/scripts/render-wrangler-config.test.ts で確かめる。
 *
 * 読む環境変数（GitHub の環境の Variables と同じ名前。docs/deploy.md）:
 * - CLOUDFLARE_ACCOUNT_ID: account_id
 * - WORKER_NAME: name（Worker の名前）
 * - D1_DATABASE_NAME・D1_DATABASE_ID: d1_databases の DB
 * - QUEUE_PREFIX: キューの名前の頭（終わりの `-fire`・`-github-sync`・`-slack`・`-axiom` は wrangler.jsonc のまま）
 * - WORKER_VAR_<名前>: vars の <名前>（wrangler.jsonc の vars にある名前だけ。GitHub の Variables は GITHUB_ で始められないため、頭を付ける）
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** vars の値を渡す環境変数の頭 */
export const VAR_PREFIX = "WORKER_VAR_";

/** 渡さなくてよい vars（wrangler.jsonc の値がそのまま使える。渡せばその値） */
export const OPTIONAL_VARS: ReadonlySet<string> = new Set(["ROUTINE_FIRE_BETA", "GITHUB_API_URL"]);

/** キューの名前の終わり。受け手は名前の終わりで見分ける（src/core/queues.ts）ので変えない */
export const QUEUE_SUFFIXES = ["-github-sync", "-fire", "-slack", "-axiom"] as const;

/** 差し込む D1 の binding */
const D1_BINDING = "DB";

/** JSONC（コメント・終わりのコンマ）を読む。文字列の中の `//`・`/*` はそのまま */
export const parseJsonc = (text: string): unknown => {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      if (i >= text.length) throw new Error("JSONC: 閉じていない文字列がある");
      out += text.slice(start, ++i);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new Error("JSONC: 閉じていないコメントがある");
      i = end + 2;
    } else {
      out += c;
      i++;
    }
  }
  // 終わりのコンマ（`,` の後に空白だけを挟んで `}`・`]`）を外す。文字列は上で写したままなので、文字列の外だけを見る
  return JSON.parse(removeTrailingCommas(out));
};

const removeTrailingCommas = (json: string): string => {
  let out = "";
  let i = 0;
  while (i < json.length) {
    const c = json[i];
    if (c === '"') {
      const start = i++;
      while (i < json.length && json[i] !== '"') i += json[i] === "\\" ? 2 : 1;
      out += json.slice(start, ++i);
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j] ?? "")) j++;
      if (json[j] === "}" || json[j] === "]") {
        i++;
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
};

type Queue = { queue: string; [k: string]: unknown };
type D1 = { binding: string; database_name: string; database_id: string; [k: string]: unknown };

/** 差し込む所だけを見た wrangler.jsonc の形（ほかの設定はそのまま写す） */
export type WranglerConfig = {
  name: string;
  account_id: string;
  queues: { producers: Queue[]; consumers: Queue[] };
  d1_databases: D1[];
  vars: Record<string, string>;
  [k: string]: unknown;
};

export type Env = Readonly<Record<string, string | undefined>>;

export type Rendered =
  | { ok: true; config: WranglerConfig; given: string[] }
  | { ok: false; errors: string[] };

const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Worker・D1・キューの名前（小文字・数字・`-`。キューは頭に使うので `-` で終わらない） */
const RESOURCE_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ZEROS = /^[0-]+$/;

/** 値の形の決まり。合わないときの誤りの文を返す（値そのものは文に入れない） */
const VAR_RULES: Readonly<Record<string, (v: string) => string | undefined>> = {
  DIRECTOR_MODE: (v) =>
    v === "live" || v === "shadow" ? undefined : "live か shadow のどちらかにする",
  ROUTINE_FIRE_URL: (v) => (isHttps(v) ? undefined : "https:// の URL にする"),
  WORKER_PUBLIC_URL: (v) => (isHttps(v) ? undefined : "https:// の URL にする"),
  GITHUB_API_URL: (v) => (isHttps(v) ? undefined : "https:// の URL にする"),
  GITHUB_REPOSITORY: (v) => (REPOSITORY.test(v) ? undefined : "owner/name の形にする"),
};

/** wrangler.jsonc で仮の値を置いている vars。仮の値と同じなら止める */
const PLACEHOLDER_VARS: ReadonlySet<string> = new Set(["ROUTINE_FIRE_URL", "WORKER_PUBLIC_URL"]);

const isHttps = (v: string): boolean => {
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 元の設定が、差し込む所の形をしているか */
const checkBase = (base: unknown): string[] => {
  if (!isObject(base)) return ["元の設定がオブジェクトでない"];
  const errors: string[] = [];
  const queues = base["queues"];
  if (
    !isObject(queues) ||
    !Array.isArray(queues["producers"]) ||
    !Array.isArray(queues["consumers"])
  )
    errors.push("元の設定に queues.producers・queues.consumers が無い");
  const d1 = base["d1_databases"];
  if (
    !Array.isArray(d1) ||
    d1.filter((d) => isObject(d) && d["binding"] === D1_BINDING).length !== 1
  )
    errors.push(`元の設定の d1_databases に binding "${D1_BINDING}" が 1 つだけあるのでない`);
  const vars = base["vars"];
  if (!isObject(vars) || !Object.values(vars).every((v) => typeof v === "string"))
    errors.push("元の設定の vars が、文字列の値だけのオブジェクトでない");
  return errors;
};

/** キューの名前の終わりを、頭だけ替える。知らない終わりなら undefined */
export const renameQueue = (queue: string, prefix: string): string | undefined => {
  const suffix = QUEUE_SUFFIXES.find((s) => queue.endsWith(s));
  return suffix === undefined ? undefined : `${prefix}${suffix}`;
};

/**
 * 元の設定（wrangler.jsonc を読んだもの）に、環境変数の値を差し込んだ設定を作る。元の設定は変えない。
 * 欠けた値・形の違う値・仮のままの値・元の vars に無い WORKER_VAR_* があれば、誤りをすべて並べて返す。
 */
export const renderConfig = (base: unknown, env: Env): Rendered => {
  const baseErrors = checkBase(base);
  if (baseErrors.length > 0) return { ok: false, errors: baseErrors };
  const config = structuredClone(base) as WranglerConfig;
  const original = base as WranglerConfig;
  const errors: string[] = [];
  const given: string[] = [];

  const read = (name: string): string | undefined => {
    const v = env[name]?.trim();
    return v === undefined || v === "" ? undefined : v;
  };
  const required = (name: string, check: (v: string) => string | undefined): string => {
    const v = read(name);
    if (v === undefined) {
      errors.push(`${name} が無い`);
      return "";
    }
    const problem = check(v);
    if (problem !== undefined) errors.push(`${name} の形が違う（${problem}）`);
    else given.push(name);
    return v;
  };

  config.account_id = required("CLOUDFLARE_ACCOUNT_ID", (v) =>
    !ACCOUNT_ID.test(v)
      ? "小文字の 16 進で 32 文字にする"
      : ZEROS.test(v)
        ? "仮の値（0 だけ）のまま"
        : undefined,
  );
  config.name = required("WORKER_NAME", (v) =>
    RESOURCE_NAME.test(v) ? undefined : "小文字・数字・- にする",
  );

  const dbName = required("D1_DATABASE_NAME", (v) =>
    RESOURCE_NAME.test(v) ? undefined : "小文字・数字・- にする",
  );
  const dbId = required("D1_DATABASE_ID", (v) =>
    !UUID.test(v) ? "小文字の UUID にする" : ZEROS.test(v) ? "仮の値（0 だけ）のまま" : undefined,
  );
  config.d1_databases = config.d1_databases.map((d) =>
    d.binding === D1_BINDING ? { ...d, database_name: dbName, database_id: dbId } : d,
  );

  const prefix = required("QUEUE_PREFIX", (v) =>
    RESOURCE_NAME.test(v) ? undefined : "小文字・数字・- にする（- で終わらない）",
  );
  const rename = (q: Queue): Queue => {
    const queue = renameQueue(q.queue, prefix);
    if (queue === undefined) {
      errors.push(
        `元の設定のキュー ${q.queue} の終わりが ${QUEUE_SUFFIXES.join("・")} のどれでもない`,
      );
      return q;
    }
    return { ...q, queue };
  };
  config.queues = {
    ...config.queues,
    producers: config.queues.producers.map(rename),
    consumers: config.queues.consumers.map(rename),
  };

  const vars: Record<string, string> = {};
  for (const [key, baseValue] of Object.entries(original.vars)) {
    const name = `${VAR_PREFIX}${key}`;
    const v = read(name);
    if (v === undefined) {
      if (OPTIONAL_VARS.has(key)) vars[key] = baseValue;
      else errors.push(`${name} が無い`);
      continue;
    }
    const problem =
      VAR_RULES[key]?.(v) ??
      (PLACEHOLDER_VARS.has(key) && v === baseValue ? "wrangler.jsonc の仮の値のまま" : undefined);
    if (problem !== undefined) errors.push(`${name} の形が違う（${problem}）`);
    else given.push(name);
    vars[key] = v;
  }
  config.vars = vars;
  for (const name of Object.keys(env).sort()) {
    if (!name.startsWith(VAR_PREFIX)) continue;
    const key = name.slice(VAR_PREFIX.length);
    if (!(key in original.vars) && read(name) !== undefined)
      errors.push(`${name} は wrangler.jsonc の vars に無い名前（書き間違い？）`);
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, config, given };
};

/** 作ったファイルの中身。頭に、作った物で commit しないことを書く */
export const renderFile = (config: WranglerConfig): string =>
  [
    "// scripts/render-wrangler-config.ts が wrangler.jsonc から作った配りの設定。commit しない（docs/deploy.md）",
    JSON.stringify(config, null, 2),
    "",
  ].join("\n");

type Options = { base: string; out: string };

export const parseArgs = (argv: readonly string[]): Options => {
  const opts: Options = { base: "wrangler.jsonc", out: "wrangler.deploy.local.jsonc" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const v = argv[i + 1];
    if ((arg === "--base" || arg === "--out") && v !== undefined && !v.startsWith("--")) {
      opts[arg === "--base" ? "base" : "out"] = v;
      i++;
    } else {
      throw new Error(`知らない引数: ${arg}（--base <元の設定> --out <作るファイル>）`);
    }
  }
  // 作るファイルは .gitignore の wrangler.*.local.jsonc に入る名前に限る（本物の値を commit しない）
  if (!/^wrangler\.[^/\\]+\.local\.jsonc$/.test(opts.out.split(/[/\\]/).pop() ?? ""))
    throw new Error(`--out は wrangler.<名前>.local.jsonc の形にする: ${opts.out}`);
  return opts;
};

const main = (): number => {
  const opts = parseArgs(process.argv.slice(2));
  const rendered = renderConfig(parseJsonc(readFileSync(opts.base, "utf8")), process.env);
  if (!rendered.ok) {
    console.error("配りの設定を作れない（値は GitHub の環境の Variables に置く。docs/deploy.md）:");
    for (const e of rendered.errors) console.error(`- ${e}`);
    return 1;
  }
  writeFileSync(opts.out, renderFile(rendered.config));
  console.log(`配りの設定を書いた: ${opts.out}（差し込んだ値: ${rendered.given.join("・")}）`);
  return 0;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  }
}
