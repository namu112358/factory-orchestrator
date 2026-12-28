/**
 * 配りの設定のファイルを作る道具（手順は docs/runbooks/deploy.md）。
 *
 *   node --experimental-strip-types scripts/render-wrangler-config.ts [--base wrangler.jsonc] [--out wrangler.deploy.local.jsonc]
 *     [--secrets-out <絶対パス>] [--names-out <パス>]
 *
 * リポジトリの wrangler.jsonc を元に、Worker の GitHub の環境の値（アカウントの ID・Worker の名前・D1・キュー・vars）を
 * 差し込んだ設定を、`.local.jsonc` で終わるファイル（.gitignore 済み。commit しない）に書く。値は出力しない（名前だけ）。
 * 差し込む値が欠けている・形が違う・仮の値のままのときは、書かずに誤りで止まる（終わりの値 1）。
 * `--secrets-out` には Worker の秘密の値（`wrangler deploy --secrets-file` に渡す JSON）を、`--names-out` には配る変数と
 * 秘密の値の名前（scripts/check-worker-values.ts に渡す）を書く。`--names-out` は、値の誤りで止まるときも書く。
 *
 * 決め方は純な関数（parseJsonc・valuesOf・renderConfig）に置き、test/scripts/render-wrangler-config.test.ts で確かめる。
 *
 * 値は、ワークフローが環境の Secrets・Variables をまるごと JSON で渡す（GH_SECRETS・GH_VARS）。無ければ環境変数から読む（手元）。
 * 名前（docs/runbooks/deploy.md）:
 * - CLOUDFLARE_ACCOUNT_ID: account_id
 * - WORKER_NAME: name（Worker の名前）。無ければ、GitHub の環境の名前（ワークフローが DEPLOY_ENVIRONMENT で渡す）
 * - D1_DATABASE_NAME・D1_DATABASE_ID: d1_databases の DB。名前が無ければ factory-records。ID が無ければ、Cloudflare の API から
 *   名前の完全一致で引く（scripts/deploy-lookups.ts）
 * - QUEUE_PREFIX: キューの名前の頭。無ければ、Worker の名前（終わりの `-fire`・`-github-sync`・`-issue-label`・`-slack` は wrangler.jsonc のまま）
 * - WORKER_VAR_ROUTINE_FIRE_URL・WORKER_SECRET_ROUTINE_FIRE_TOKEN: 既定の口。2 つで 1 組で、どちらも無ければ既定の口は無い
 * - WORKER_VAR_<名前>: Worker の変数。WORKER_SECRET_<名前>: Worker の秘密の値（Secrets だけ）。
 *   どちらも src/repository/core/env-names.ts の表にある名前だけ（GitHub の名前は GITHUB_ で始められないため、頭を付ける）。
 *   表で hidden の変数も Secrets だけ（表の githubPlace）。WORKER_VAR_WORKER_PUBLIC_URL が無ければ、アカウントの workers.dev の
 *   サブドメインを Cloudflare の API から読み、Worker の名前と組み立てる（伏せ字の命令 `::add-mask::` を先に出す）
 * - ROUTINE_FIRE_PORTS_BY_LOGIN: 人ごとの起動の口（Secrets だけ）。`{"<ログイン名>": [口の並び]}` を、
 *   人ごとの秘密の値 ROUTINE_FIRE_PORTS_<ログイン名> に分けて入れる
 */
import { isAbsolute, relative, resolve } from "node:path";

import { type ParseError, parse as parseJsoncText, printParseErrorCode } from "jsonc-parser";

import { byCodeUnit } from "../src/flow/core/order.ts";
import {
  displayEnvName,
  envNameRow,
  FLAG_VALUES,
  githubPlace,
} from "../src/repository/core/env-names.ts";
import { readArgs } from "./args.ts";
import { DEFAULT_D1_NAME, type Derived, derive, type Wanted } from "./deploy-lookups.ts";
import { readInside, tempDir, writeInside } from "./paths.ts";
import { isObject, PORTS_BY_LOGIN, portsByLogin, SECRET_PREFIX } from "./ports-by-login.ts";

export const VAR_PREFIX = "WORKER_VAR_";

/** 環境の名前を、ログに出せる形にする（人ごとの名前の後ろを伏せる） */
const shownName = (name: string): string => {
  for (const prefix of [SECRET_PREFIX, VAR_PREFIX])
    if (name.startsWith(prefix)) return `${prefix}${displayEnvName(name.slice(prefix.length))}`;
  return name;
};

/** 配りが `--var` で入れる変数。環境には置かない */
export const DEPLOY_SET_VARS: ReadonlySet<string> = new Set(["GIT_SHA", "BUNDLED_PACKAGES"]);

/**
 * 渡さなくてよい vars（wrangler.jsonc の値がそのまま使える。渡せばその値）。DIRECTOR_MODE は shadow（書き込まない側）、
 * ROUTINE_FIRE_URL は空（既定の口が無い）になる。この 2 つの wrangler.jsonc の値は、テストで縛る
 */
export const OPTIONAL_VARS: ReadonlySet<string> = new Set([
  "DIRECTOR_MODE",
  "ROUTINE_FIRE_URL",
  "ROUTINE_FIRE_BETA",
  "GITHUB_API_URL",
]);

/**
 * 別の変数のどれかを置けば渡さなくてよい vars（鍵 → その変数の並び）。GitHub App を入れたリポジトリだけを台帳で動かす
 * Worker は、環境変数のリポジトリを持たない。App を管理画面から作る Worker は、App の ID の代わりにアカウントの名前を置く
 * （docs/runbooks/console.md の 8）。どれも無ければ、何も見ない Worker を配ることになるので止める
 */
const OPTIONAL_WITH: Readonly<Record<string, readonly string[]>> = {
  GITHUB_REPOSITORY: ["GITHUB_APP_ID", "GITHUB_ACCOUNT"],
};

const isNeeded = (key: string, read: (name: string) => string | undefined): boolean =>
  !OPTIONAL_VARS.has(key) &&
  !(OPTIONAL_WITH[key] ?? []).some((instead) => read(`${VAR_PREFIX}${instead}`) !== undefined);

const missingVar = (key: string): string => {
  const instead = (OPTIONAL_WITH[key] ?? []).map((name) => `${VAR_PREFIX}${name}`);
  const hint = instead.length === 0 ? "" : `（${instead.join(" か ")} を置けば、無くてよい）`;
  return `${VAR_PREFIX}${key} が無い${hint}`;
};

/** 既定の口のトークン。ROUTINE_FIRE_URL と 2 つで 1 組（src/dispatch/core/ports.ts） */
export const DEFAULT_PORT_TOKEN = "ROUTINE_FIRE_TOKEN";

/** 置かなければ、配りが Cloudflare から組み立てる vars（鍵 → `Derived` からの読み方） */
const DERIVED_VARS: Readonly<Record<string, (derived: Derived) => string | undefined>> = {
  WORKER_PUBLIC_URL: (derived) => derived.workerPublicUrl,
};

/** キューの名前の終わり。受け手は名前の終わりで見分ける（src/repository/core/queues.ts）ので変えない */
export const QUEUE_SUFFIXES = ["-github-sync", "-fire", "-issue-label", "-slack"] as const;

const D1_BINDING = "DB";

/** ワークフローが渡す、配る先の GitHub の環境の名前。WORKER_NAME が無いときの Worker の名前になる */
const ENVIRONMENT_NAME = "DEPLOY_ENVIRONMENT";

/** JSONC（コメント・終わりのコンマ）を読む。読めなければ、最初の誤りの種類と位置を投げる */
export const parseJsonc = (text: string): unknown => {
  const errors: ParseError[] = [];
  const value: unknown = parseJsoncText(text, errors, { allowTrailingComma: true });
  const first = errors[0];
  if (first !== undefined)
    throw new Error(
      `JSONC を読めない: ${printParseErrorCode(first.error)}（${first.offset} 文字め）`,
    );
  return value;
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

/**
 * 配る変数と秘密の値の名前（値は持たない）。`fromSecrets`・`fromVariables` は、GitHub の環境のどちらから受けたかの
 * 表の名前（人ごとの口は ROUTINE_FIRE_PORTS_BY_LOGIN の 1 つ）。置き場の一覧（scripts/check-worker-values.ts）に使う
 */
export type Names = {
  vars: string[];
  secrets: string[];
  fromSecrets: string[];
  fromVariables: string[];
  /** 表では任意でも、配りが要る変数（wrangler.jsonc の vars のうち、渡さなくてよいもの以外） */
  requiredVars: string[];
};

export type Rendered =
  | {
      ok: true;
      config: WranglerConfig;
      secrets: Record<string, string>;
      names: Names;
      given: string[];
    }
  /** 止まるときも、名前は返す（置き場の一覧を、値が足りない・置き場を間違えたときにこそ出すため） */
  | { ok: false; errors: string[]; names?: Names };

const ACCOUNT_ID = /^[0-9a-f]{32}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** Worker・D1・キューの名前（小文字・数字・`-`。キューは頭に使うので `-` で終わらない） */
const RESOURCE_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const nameProblem = (v: string): string | undefined =>
  RESOURCE_NAME.test(v) ? undefined : "小文字・数字・- にする";
const usableName = (v: string): string | undefined =>
  nameProblem(v) === undefined ? v : undefined;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const ZEROS = /^[0-]+$/u;

/** 値の形の決まり。合わないときの誤りの文を返す（値そのものは文に入れない） */
const VAR_RULES: Readonly<Record<string, (v: string) => string | undefined>> = {
  DIRECTOR_MODE: (v) =>
    ["live", "shadow", "paused"].includes(v) ? undefined : "live・shadow・paused のどれかにする",
  ROUTINE_FIRE_URL: (v) => (isHttps(v) ? undefined : "https:// の URL にする"),
  WORKER_PUBLIC_URL: (v) => (isHttps(v) ? undefined : "https:// の URL にする"),
  GITHUB_API_URL: (v) => (isHttps(v) ? undefined : "https:// の URL にする"),
  GITHUB_REPOSITORY: (v) => (REPOSITORY.test(v) ? undefined : "owner/name の形にする"),
};

/** wrangler.jsonc で仮の値を置いている vars。仮の値と同じなら止める */
const PLACEHOLDER_VARS: ReadonlySet<string> = new Set(["WORKER_PUBLIC_URL"]);

/** 変数の値の決まり（入・切は true・false だけ） */
const varProblem = (key: string, v: string): string | undefined =>
  VAR_RULES[key]?.(v) ??
  (envNameRow(key)?.flag === true && !FLAG_VALUES.has(v) ? "true か false にする" : undefined);

const isHttps = (v: string): boolean => {
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
};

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

/**
 * トークンだけでは口にならない。置いたつもりの既定の口が、黙って無いことになるのを止める。
 * URL だけのほうは、Cloudflare に残るトークンも見て scripts/check-worker-values.ts が止める
 */
const tokenWithoutUrl = (
  secrets: Readonly<Record<string, string>>,
  url: string | undefined,
): string[] =>
  DEFAULT_PORT_TOKEN in secrets && url === undefined
    ? [
        `${SECRET_PREFIX}${DEFAULT_PORT_TOKEN} はあるが ${VAR_PREFIX}ROUTINE_FIRE_URL が無い（既定の口は 2 つで 1 組。使わないなら両方を消す）`,
      ]
    : [];

/** キューの名前の終わりを、頭だけ替える。知らない終わりなら undefined */
export const renameQueue = (queue: string, prefix: string): string | undefined => {
  const suffix = QUEUE_SUFFIXES.find((s) => queue.endsWith(s));
  return suffix === undefined ? undefined : `${prefix}${suffix}`;
};

/** 環境の値を読む口。誤りは `errors` に、差し込んだ名前は `given` に足す */
const readers = (env: Env, errors: string[], given: string[]) => {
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

  /** 値が無ければ `fallback` を使う。`fallback` も無ければ、値が無い誤りにする */
  const requiredOr = (
    name: string,
    fallback: { value: string | undefined; label: string },
    check: (v: string) => string | undefined,
  ): string => {
    if (read(name) !== undefined || fallback.value === undefined) return required(name, check);
    const problem = check(fallback.value);
    if (problem !== undefined)
      errors.push(
        `${name} が無く、代わりの${fallback.label}は使えない（${problem}）。${name} を置く`,
      );
    else given.push(`${name}（${fallback.label}）`);
    return fallback.value;
  };
  return { read, required, requiredOr };
};

/** 差し込みの間に貯めるものを用意する。`errors` と `given` は、足した順のまま人に見せる */
const startPlacing = (env: Env, variables: ReadonlySet<string>) => {
  const errors: string[] = [];
  const given: string[] = [];
  const fromSecrets: string[] = [];
  const fromVariables: string[] = [];
  /** GitHub の環境の名前 `name` で受けた値を、表の名前 `key` で、受けた側に残す */
  const from = (name: string, key: string): void => {
    (variables.has(name) ? fromVariables : fromSecrets).push(key);
  };
  return { ...readers(env, errors, given), errors, given, fromSecrets, fromVariables, from };
};
type Placing = ReturnType<typeof startPlacing>;

type Values = Record<string, string>;
/** 配る変数と秘密の値 */
type Placed = { vars: Values; secrets: Values };

/** ID の形の決まり。仮の値（0 だけ）のままも断る */
const idProblem = (form: RegExp, hint: string) => (v: string) => {
  if (!form.test(v)) return hint;
  return ZEROS.test(v) ? "仮の値（0 だけ）のまま" : undefined;
};

/** アカウント・Worker の名前・D1・キューを `config` に差し込む */
const placeResources = (config: WranglerConfig, placing: Placing, derived: Derived): void => {
  const { errors, read, required, requiredOr } = placing;
  config.account_id = required(
    "CLOUDFLARE_ACCOUNT_ID",
    idProblem(ACCOUNT_ID, "小文字の 16 進で 32 文字にする"),
  );
  config.name = requiredOr(
    "WORKER_NAME",
    { value: read(ENVIRONMENT_NAME), label: "環境の名前" },
    nameProblem,
  );

  const dbName = requiredOr(
    "D1_DATABASE_NAME",
    { value: DEFAULT_D1_NAME, label: "既定の名前" },
    nameProblem,
  );
  const dbId = requiredOr(
    "D1_DATABASE_ID",
    { value: derived.d1DatabaseId, label: "Cloudflare から名前で引いた ID" },
    idProblem(UUID, "小文字の UUID にする"),
  );
  config.d1_databases = config.d1_databases.map((d) =>
    d.binding === D1_BINDING ? { ...d, database_name: dbName, database_id: dbId } : d,
  );

  const prefix = requiredOr(
    "QUEUE_PREFIX",
    // Worker の名前が誤りのときは、その誤りだけを出す
    { value: usableName(config.name), label: "Worker の名前" },
    (v) => (RESOURCE_NAME.test(v) ? undefined : "小文字・数字・- にする（- で終わらない）"),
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
};

/** 受けた値の形が違えば誤りに、合っていれば差し込んだ名前（`label`）に足す */
const noteValue = (
  { errors, given }: Placing,
  shown: string,
  problem: string | undefined,
  label: string = shown,
): void => {
  if (problem === undefined) given.push(label);
  else errors.push(`${shown} の形が違う（${problem}）`);
};

/** wrangler.jsonc の vars にある変数の値の決まり。仮の値のままも断る */
const baseVarProblem = (key: string, v: string, baseValue: string): string | undefined =>
  varProblem(key, v) ??
  (PLACEHOLDER_VARS.has(key) && v === baseValue ? "wrangler.jsonc の仮の値のまま" : undefined);

/**
 * wrangler.jsonc の vars の 1 つに配る値を決める（環境の値 → Cloudflare から組み立てた値 → 要らないものは元の値）。
 * 形が違う値も返す（配る名前に残すため）。要るのに無ければ undefined
 */
const baseVarValue = (key: string, baseValue: string, placing: Placing, derived: Derived) => {
  const name = `${VAR_PREFIX}${key}`;
  const placed = placing.read(name);
  const v = placed ?? DERIVED_VARS[key]?.(derived);
  if (v === undefined) {
    if (!isNeeded(key, placing.read)) return baseValue;
    placing.errors.push(missingVar(key));
    return undefined;
  }
  const label = placed === undefined ? `${name}（Cloudflare から組み立てた）` : name;
  noteValue(placing, name, baseVarProblem(key, v, baseValue), label);
  if (placed !== undefined) placing.from(name, key);
  return v;
};

const placeBaseVars = (baseVars: Values, placing: Placing, derived: Derived): Values => {
  const vars: Values = {};
  for (const [key, baseValue] of Object.entries(baseVars)) {
    const v = baseVarValue(key, baseValue, placing, derived);
    if (v !== undefined) vars[key] = v;
  }
  return vars;
};

/** WORKER_VAR_*・WORKER_SECRET_* の名前を断る理由。置いてよい名前なら undefined */
const envNameProblem = (shown: string, key: string, isVar: boolean): string | undefined => {
  const row = envNameRow(key);
  if (row === undefined)
    return `${shown} は表（src/repository/core/env-names.ts）に無い名前（書き間違い？）`;
  if (row.prefix)
    return `${shown} は名前にログイン名が入り、配りのログに出る。${PORTS_BY_LOGIN} に、ログイン名を鍵にした JSON でまとめて置く（docs/design/routines.md）`;
  if (DEPLOY_SET_VARS.has(key)) return `${shown} は配りが入れる。環境には置かない`;
  if (isVar && row.kind === "secret")
    return `${shown} は秘密の値。${SECRET_PREFIX}${key} として Secrets に置く`;
  if (!isVar && row.kind === "var") return `${shown} は変数。${VAR_PREFIX}${key} に置く`;
  return undefined;
};

/** 頭を外した環境の名前（`key` は表の名前） */
type EnvKey = { key: string; isVar: boolean };

/** 環境の名前の頭から、変数か秘密の値かを見分ける。どちらの頭も無ければ undefined */
const parseEnvName = (name: string): EnvKey | undefined => {
  if (name.startsWith(VAR_PREFIX)) return { key: name.slice(VAR_PREFIX.length), isVar: true };
  if (name.startsWith(SECRET_PREFIX))
    return { key: name.slice(SECRET_PREFIX.length), isVar: false };
  return undefined;
};

const placeEnvName = (
  name: string,
  { key, isVar }: EnvKey,
  { vars, secrets }: Placed,
  placing: Placing,
): void => {
  const v = placing.read(name);
  if (v === undefined) return;
  const shown = shownName(name);
  const refused = envNameProblem(shown, key, isVar);
  if (refused !== undefined) {
    placing.errors.push(refused);
    return;
  }
  noteValue(placing, shown, isVar ? varProblem(key, v) : undefined);
  (isVar ? vars : secrets)[key] = v;
  placing.from(name, key);
};

/** wrangler.jsonc の vars に無い変数と、秘密の値を差し込む。表（src/repository/core/env-names.ts）にある名前だけを受ける */
const placeEnvNames = (env: Env, baseVars: Values, placed: Placed, placing: Placing): void => {
  for (const name of Object.keys(env).sort(byCodeUnit)) {
    const envKey = parseEnvName(name);
    if (envKey === undefined || (envKey.isVar && envKey.key in baseVars)) continue;
    placeEnvName(name, envKey, placed, placing);
  }
};

/** 人ごとの起動の口を秘密の値に足し、既定の口の組がそろっているかを見る */
const placePortsByLogin = (secrets: Values, { errors, given, read, from }: Placing): void => {
  const byLogin = read(PORTS_BY_LOGIN);
  if (byLogin !== undefined) {
    const ports = portsByLogin(byLogin);
    errors.push(...ports.errors);
    Object.assign(secrets, ports.secrets);
    given.push(`${PORTS_BY_LOGIN}（${Object.keys(ports.secrets).length} 人）`);
    from(PORTS_BY_LOGIN, PORTS_BY_LOGIN);
  }
  errors.push(...tokenWithoutUrl(secrets, read(`${VAR_PREFIX}ROUTINE_FIRE_URL`)));
};

const namesOf = (
  { vars, secrets }: Placed,
  baseVars: Values,
  { read, fromSecrets, fromVariables }: Placing,
): Names => ({
  vars: [...Object.keys(vars), ...DEPLOY_SET_VARS].sort(byCodeUnit),
  secrets: Object.keys(secrets).sort(byCodeUnit),
  fromSecrets: fromSecrets.toSorted(byCodeUnit),
  fromVariables: fromVariables.toSorted(byCodeUnit),
  requiredVars: Object.keys(baseVars)
    .filter((key) => isNeeded(key, read) && !(key in DERIVED_VARS))
    .sort(byCodeUnit),
});

/**
 * 元の設定（wrangler.jsonc を読んだもの）に、環境の値を差し込んだ設定を作る。元の設定は変えない。
 * 欠けた値・形の違う値・仮のままの値・表に無い名前・種類の違う頭（変数を WORKER_SECRET_ に置いたなど）があれば、
 * 誤りをすべて並べて返す。
 */
export const renderConfig = (
  base: unknown,
  env: Env,
  /** Variables から受けた名前（valuesOf）。ほかは Secrets から受けたとみなす */
  variables: ReadonlySet<string> = new Set(),
  /** 置いていない値のうち、Cloudflare から引けたもの（lookupsFor で決めたものを引く） */
  derived: Derived = {},
): Rendered => {
  const baseErrors = checkBase(base);
  if (baseErrors.length > 0) return { ok: false, errors: baseErrors };
  const config = structuredClone(base) as WranglerConfig;
  const original = base as WranglerConfig;
  const placing = startPlacing(env, variables);

  placeResources(config, placing, derived);
  const placed: Placed = { vars: placeBaseVars(original.vars, placing, derived), secrets: {} };
  placeEnvNames(env, original.vars, placed, placing);
  placePortsByLogin(placed.secrets, placing);
  config.vars = placed.vars;

  const { errors, given } = placing;
  const names = namesOf(placed, original.vars, placing);
  if (errors.length > 0) return { ok: false, errors, names };
  return { ok: true, config, secrets: placed.secrets, names, given };
};

/**
 * 置いていない値のうち、Cloudflare から引くもの（置いた値が先）。アカウントの ID・名前が無い・形が違うときは引かない
 * （その誤りは renderConfig が出す）
 */
export const lookupsFor = (env: Env): Wanted | undefined => {
  const { read } = readers(env, [], []);
  const accountId = read("CLOUDFLARE_ACCOUNT_ID");
  if (accountId === undefined || !ACCOUNT_ID.test(accountId)) return undefined;
  const wanted: Wanted = { accountId };
  const workerName = usableName(read("WORKER_NAME") ?? read(ENVIRONMENT_NAME) ?? "");
  if (read(`${VAR_PREFIX}WORKER_PUBLIC_URL`) === undefined && workerName !== undefined)
    wanted.workerName = workerName;
  const databaseName = usableName(read("D1_DATABASE_NAME") ?? DEFAULT_D1_NAME);
  if (read("D1_DATABASE_ID") === undefined && databaseName !== undefined)
    wanted.databaseName = databaseName;
  return wanted.workerName === undefined && wanted.databaseName === undefined ? undefined : wanted;
};

/**
 * ワークフローが渡す環境の Secrets・Variables（`toJSON(secrets)`・`toJSON(vars)`）を、名前と値の 1 つの表にし、
 * Variables から来た名前を `variables` に残す。渡されていなければ、環境変数のまま読む（手元で作るとき）。
 * Secrets に置く名前（秘密の値・hidden の変数・人ごとの口）を Variables に置いた・同じ名前が両方にあるときは誤り
 */
export const valuesOf = (
  env: Env,
): { values: Env; variables: ReadonlySet<string>; errors: string[] } => {
  const errors: string[] = [];
  const parse = (key: "GH_SECRETS" | "GH_VARS"): Record<string, string> => {
    const raw = env[key];
    if (raw === undefined || raw.trim() === "") return {};
    try {
      const v: unknown = JSON.parse(raw);
      if (!isObject(v)) throw new Error("not an object");
      return Object.fromEntries(
        Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string"),
      );
    } catch {
      errors.push(`${key} が JSON のオブジェクトでない`);
      return {};
    }
  };
  const secrets = parse("GH_SECRETS");
  const vars = parse("GH_VARS");
  for (const name of Object.keys(vars).sort(byCodeUnit)) {
    if (secretOnly(name))
      errors.push(
        `${shownName(name)} が Variables にある。値はもう公開のログに出ている。漏れたものとして扱う。Secrets に置き直す`,
      );
    if (name in secrets)
      errors.push(`${shownName(name)} が Secrets と Variables の両方にある。1 つにする`);
  }
  const rest = Object.fromEntries(
    Object.entries(env).filter(([k]) => k !== "GH_SECRETS" && k !== "GH_VARS"),
  );
  return {
    values: { ...rest, ...vars, ...secrets },
    variables: new Set(Object.keys(vars)),
    errors,
  };
};

/** GitHub の Secrets にだけ置ける名前（表の githubPlace）。表に無い名前は、頭で決める */
const secretOnly = (name: string): boolean => {
  if (name === PORTS_BY_LOGIN || name.startsWith(SECRET_PREFIX)) return true;
  if (!name.startsWith(VAR_PREFIX)) return false;
  const row = envNameRow(name.slice(VAR_PREFIX.length));
  return row !== undefined && githubPlace(row) === "Secrets";
};

/** 作ったファイルの中身。頭に、作った物で commit しないことを書く */
export const renderFile = (config: WranglerConfig): string =>
  [
    "// scripts/render-wrangler-config.ts が wrangler.jsonc から作った配りの設定。commit しない（docs/runbooks/deploy.md）",
    JSON.stringify(config, null, 2),
    "",
  ].join("\n");

type Options = { base: string; out: string; secretsOut?: string; namesOut?: string };

export const parseArgs = (argv: readonly string[], cwd: string = process.cwd()): Options => {
  const { values } = readArgs(
    {
      args: [...argv],
      options: {
        base: { type: "string", default: "wrangler.jsonc" },
        out: { type: "string", default: "wrangler.deploy.local.jsonc" },
        "secrets-out": { type: "string" },
        "names-out": { type: "string" },
      },
    },
    "--base <元の設定> --out <作るファイル> --secrets-out <絶対パス> --names-out <パス>",
  );
  const opts: Options = {
    base: values.base,
    out: values.out,
    ...(values["secrets-out"] === undefined ? {} : { secretsOut: values["secrets-out"] }),
    ...(values["names-out"] === undefined ? {} : { namesOut: values["names-out"] }),
  };
  // 作るファイルは .gitignore の wrangler.*.local.jsonc に入る名前に限る（本物の値を commit しない）
  if (!/^wrangler\.[^/\\]+\.local\.jsonc$/u.test(opts.out.split(/[/\\]/u).pop() ?? ""))
    throw new Error(`--out は wrangler.<名前>.local.jsonc の形にする: ${opts.out}`);
  // 秘密の値のファイルは、リポジトリの外の絶対パスに限る（作業の木に残して commit しない）
  if (opts.secretsOut !== undefined) {
    const rel = relative(cwd, opts.secretsOut);
    if (!isAbsolute(opts.secretsOut) || !rel.startsWith(".."))
      throw new Error(`--secrets-out は、今のディレクトリの外の絶対パスにする: ${opts.secretsOut}`);
  }
  return opts;
};

/** 設定のファイルを作業の木に、秘密の値を作業の木の外（本人だけが読める権限）に書く */
export const writeRendered = (
  opts: Options,
  rendered: { config: WranglerConfig; secrets: Record<string, string> },
): void => {
  writeInside(opts.out, process.cwd(), renderFile(rendered.config));
  if (opts.secretsOut !== undefined)
    writeInside(opts.secretsOut, tempDir(process.env), JSON.stringify(rendered.secrets), 0o600);
};

/** 作れなかった理由を出して、終わりの値 1 を返す */
export const refuse = (title: string, errors: readonly string[]): number => {
  console.error(title);
  for (const e of errors) console.error(`- ${e}`);
  return 1;
};

const main = async (): Promise<number> => {
  const opts = parseArgs(process.argv.slice(2));
  const { values, variables, errors } = valuesOf(process.env);
  const derived = await derive(lookupsFor(values), values["CLOUDFLARE_API_TOKEN"], errors);
  const rendered = renderConfig(
    parseJsonc(readInside(opts.base, process.cwd())),
    values,
    variables,
    derived,
  );
  if (!rendered.ok) errors.push(...rendered.errors);
  if (opts.namesOut !== undefined && rendered.names !== undefined)
    writeInside(opts.namesOut, tempDir(process.env), JSON.stringify(rendered.names));
  if (!rendered.ok || errors.length > 0) {
    return refuse(
      "配りの設定を作れない（値は Worker の GitHub の環境に置く。docs/runbooks/deploy.md）:",
      errors,
    );
  }
  writeRendered(opts, rendered);
  console.log(`配りの設定を書いた: ${opts.out}（差し込んだ値: ${rendered.given.join("・")}）`);
  return 0;
};

/** 道具として起こされたときだけ main を流す（試験が読み込んだときは流さない）。投げた誤りは、文だけを出して 1 で終える */
export const runAsScript = async (filename: string, run: () => Promise<number>): Promise<void> => {
  if (process.argv[1] === undefined || resolve(process.argv[1]) !== filename) return;
  try {
    process.exitCode = await run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
};

await runAsScript(import.meta.filename, main);
