/**
 * 配りの前に、Worker の今の値の名前と、GitHub の環境から配る名前を突き合わせる（置き場は GitHub の環境だけ。docs/runbooks/deploy.md）。
 *
 *   node --experimental-strip-types scripts/check-worker-values.ts <Worker の名前と種類の JSON> <配る名前の JSON> [<一覧の出力先>]
 *
 * 1 つめは Cloudflare の Worker の設定の答えから名前と種類だけを写したもの（`[{ "name", "type" }]`。初めての配りは `[]`）。
 * 2 つめは scripts/render-wrangler-config.ts の `--names-out`。どちらも値は入っていない。外につながず、ファイルを読むだけ。
 * 人ごとの名前（ログイン名を含む）は、前置きだけを出す。
 * 3 つめを渡すと、表（src/repository/core/env-names.ts）から作った置き場の一覧（markdown）を書く（ワークフローのまとめ）。
 * 名前ごとの置き場を markdown の文書に写さず、人が GitHub の画面で値を置くときに Actions のまとめで確かめるため。
 *
 * 終わりの値: 0 は配ってよい。1 はファイルを読めない・引数が違う。
 * 2 は止める（必ず要る秘密の値がどこにも無い・どれか 1 組が要る値がどの組もそろわない・既定の口の URL だけがある・Cloudflare にだけある変数があり、配ると消える）。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { bindingsOf, type WorkerBinding } from "../src/repository/core/env-bindings.ts";
import type { EnvName } from "../src/repository/core/env-name.ts";
import {
  displayEnvName,
  ENV_NAMES,
  envNameRow,
  githubPlace,
} from "../src/repository/core/env-names.ts";
import { checkPlacement, type ProvidedNames } from "../src/repository/core/env-placement.ts";
import { PORTS_BY_LOGIN, SECRET_PREFIX } from "./ports-by-login.ts";
import { DEFAULT_PORT_TOKEN, DEPLOY_SET_VARS, VAR_PREFIX } from "./render-wrangler-config.ts";

export type CheckResult = { code: 0 | 1 | 2; report: string };

const join = (names: readonly string[]): string =>
  [...new Set(names.map(displayEnvName))].join("・");

/** Cloudflare にだけある変数を、GitHub の環境のどの名前に移すか（表の種類で決まる） */
const moveTo = (name: string): string => {
  const row = envNameRow(name);
  if (row?.prefix)
    return `${displayEnvName(name)} → ROUTINE_FIRE_PORTS_BY_LOGIN（ログイン名を鍵にした JSON）`;
  return `${displayEnvName(name)} → ${row?.kind === "secret" ? "WORKER_SECRET_" : "WORKER_VAR_"}${displayEnvName(name)}`;
};

/** 配る名前と、GitHub の Secrets・Variables のどちらから受けたかの表の名前（scripts/render-wrangler-config.ts の Names） */
export type GivenNames = ProvidedNames & {
  fromSecrets: readonly string[];
  fromVariables: readonly string[];
  requiredVars: readonly string[];
};

const namesOf = (value: unknown): GivenNames | null => {
  if (typeof value !== "object" || value === null) return null;
  const { vars, secrets, fromSecrets, fromVariables, requiredVars } = value as Record<
    string,
    unknown
  >;
  const strings = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => typeof x === "string");
  return strings(vars) &&
    strings(secrets) &&
    strings(fromSecrets) &&
    strings(fromVariables) &&
    strings(requiredVars)
    ? { vars, secrets, fromSecrets, fromVariables, requiredVars }
    : null;
};

type PlaceRow = { cells: string[]; present: boolean; required: boolean };

const githubName = (row: EnvName): string => {
  if (row.prefix) return PORTS_BY_LOGIN;
  if (DEPLOY_SET_VARS.has(row.name)) return row.name;
  return `${row.kind === "secret" ? SECRET_PREFIX : VAR_PREFIX}${row.name}`;
};

const placeLabel = (row: EnvName): string => {
  if (DEPLOY_SET_VARS.has(row.name)) return "置かない（配りが入れる）";
  return githubPlace(row) === "Secrets" ? "Secrets" : "Variables（Secrets でも通る）";
};

const needLabel = (row: EnvName, given: GivenNames): string => {
  if (row.need === "required") return "必ず";
  return given.requiredVars.includes(row.name) ? "必ず（配りが要る）" : "任意";
};

const foundIn = (row: EnvName, bindings: readonly WorkerBinding[], given: GivenNames): string[] => {
  const key = row.prefix ? PORTS_BY_LOGIN : row.name;
  // 人ごとの口は、どの人の名前でも表の同じ行になる（envNameRow は前置きの行より先に ROUTINE_FIRE_PORTS_DEFAULT を当てる）
  return [
    given.fromSecrets.includes(key) ? "GitHub の Secrets" : "",
    given.fromVariables.includes(key) ? "GitHub の Variables" : "",
    bindings.some((b) => envNameRow(b.name) === row) ? "Cloudflare" : "",
  ].filter((w) => w !== "");
};

const placeRow = (
  row: EnvName,
  bindings: readonly WorkerBinding[],
  given: GivenNames,
): PlaceRow => {
  const where = foundIn(row, bindings, given);
  const need = needLabel(row, given);
  return {
    cells: [
      `\`${githubName(row)}\``,
      placeLabel(row),
      row.kind === "secret" ? "秘密の値" : "変数",
      need,
      where.length > 0 ? where.join("・") : "無い",
    ],
    present: where.length > 0,
    required: need !== "任意",
  };
};

/**
 * 表の行ごとの置き場の一覧（markdown）。名前だけで、値もログイン名も出さない。
 * 必ず要るもの・今どこかにあるものを先に並べ、ほかの行はたたむ
 */
export function placeList(bindings: readonly WorkerBinding[], given: GivenNames): string {
  const head = [
    "| GitHub の名前 | 置き場 | Cloudflare での種類 | 要るか | 今どこにあるか |",
    "| --- | --- | --- | --- | --- |",
  ];
  const line = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;
  const shown: string[] = [];
  const folded: string[] = [];
  for (const row of ENV_NAMES) {
    const { cells, present, required } = placeRow(row, bindings, given);
    (required || present ? shown : folded).push(line(cells));
  }
  return [
    "### 置き場の一覧（src/repository/core/env-names.ts の表から作る）",
    "",
    ...head,
    ...shown,
    "",
    "<details>",
    `<summary>ほかの任意の名前（${folded.length} 個。どこにも無い）</summary>`,
    "",
    ...head,
    ...folded,
    "",
    "</details>",
    "",
  ].join("\n");
}

/**
 * 既定の口の URL を GitHub の環境に置いたのに、トークンが GitHub の環境にも Cloudflare にも無いか。URL だけでは口にならず、
 * 登録の無い人の Issue が黙って起動しなくなる。トークンだけのほうは、設定を作る段（render-wrangler-config.ts）が止める
 */
const defaultPortProblems = (bindings: readonly WorkerBinding[], given: GivenNames): string[] =>
  [...given.fromSecrets, ...given.fromVariables].includes("ROUTINE_FIRE_URL") &&
  !given.secrets.includes(DEFAULT_PORT_TOKEN) &&
  !bindings.some((b) => b.name === DEFAULT_PORT_TOKEN && b.type === "secret_text")
    ? [
        `${VAR_PREFIX}ROUTINE_FIRE_URL を置いたが、${DEFAULT_PORT_TOKEN} が GitHub の環境にも Cloudflare にも無い（止める）。既定の口を使うなら ${SECRET_PREFIX}${DEFAULT_PORT_TOKEN} を環境の Secrets に置く。使わないなら ${VAR_PREFIX}ROUTINE_FIRE_URL を消す`,
      ]
    : [];

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export function checkValues(bindingsText: string, namesText: string): CheckResult {
  const bindings = bindingsOf(parse(bindingsText));
  const provided = namesOf(parse(namesText));
  if (bindings === null) return { code: 1, report: "Worker の名前と種類の JSON を読めない" };
  if (provided === null) return { code: 1, report: "配る名前の JSON を読めない" };

  const r = checkPlacement(bindings, provided);
  const lines = [
    `GitHub の環境から配る: 変数 ${provided.vars.length} 個・秘密の値 ${provided.secrets.length} 個`,
  ];
  if (r.missingRequired.length > 0)
    lines.push(
      `必ず要る秘密の値で、GitHub の環境にも Cloudflare にも無いもの（止める）: ${join(r.missingRequired)}。WORKER_SECRET_<名前> として環境の Secrets に置く`,
    );
  if (r.missingEither.length > 0)
    lines.push(
      `どれか 1 組が要る値で、どの組も GitHub の環境にも Cloudflare にもそろっていないもの（止める）: ${r.missingEither.join("。")}。変数は WORKER_VAR_<名前>、秘密の値は WORKER_SECRET_<名前> として環境に置く`,
    );
  const defaultPort = defaultPortProblems(bindings, provided);
  lines.push(...defaultPort);
  if (r.secretsBlockingVars.length > 0)
    lines.push(
      `GitHub から変数として配る名前が、Cloudflare に秘密の値として残っている（同じ名前は配れないので止める）: ${join(r.secretsBlockingVars)}。Cloudflare の秘密の値を消してから配る（npx wrangler secret delete <名前>。ダッシュボードの Worker の Settings → Variables and Secrets でも消せる）`,
    );
  if (r.cloudflareOnlyVars.length > 0)
    lines.push(
      `Cloudflare にだけある変数（配ると消えるので止める）。GitHub の環境に移す: ${r.cloudflareOnlyVars.map(moveTo).join("・")}`,
    );
  if (r.cloudflareOnlySecrets.length > 0)
    lines.push(
      `Cloudflare にだけある秘密の値（止めない）。GitHub の環境に移すと、置き場が 1 つになる: ${r.cloudflareOnlySecrets.map(moveTo).join("・")}`,
    );
  if (r.unknownVars.length > 0)
    lines.push(`表に無い変数（もう読まない。配ると消える）: ${join(r.unknownVars)}`);
  if (r.unknownSecrets.length > 0)
    lines.push(
      `表に無い秘密の値（もう読まない。配りでは消えないので、要らなければ Cloudflare で消す）: ${join(r.unknownSecrets)}`,
    );
  const stop = [
    defaultPort,
    r.missingRequired,
    r.missingEither,
    r.cloudflareOnlyVars,
    r.secretsBlockingVars,
  ].some((list) => list.length > 0);
  if (!stop && r.cloudflareOnlySecrets.length === 0)
    lines.push("置き場: GitHub の環境だけ（Cloudflare にだけある値は無い）");
  return { code: stop ? 2 : 0, report: lines.join("\n") };
}

const main = (): number => {
  const args = process.argv.slice(2);
  if (args.length < 2 || args.length > 3 || args.some((a) => a.startsWith("-"))) {
    console.error(
      "使い方: node --experimental-strip-types scripts/check-worker-values.ts <Worker の名前と種類の JSON> <配る名前の JSON> [<一覧の出力先>]",
    );
    return 1;
  }
  const bindingsText = readFileSync(args[0], "utf8");
  const namesText = readFileSync(args[1], "utf8");
  const { code, report } = checkValues(bindingsText, namesText);
  console.log(report);
  const bindings = bindingsOf(parse(bindingsText));
  const given = namesOf(parse(namesText));
  if (args[2] !== undefined && bindings !== null && given !== null)
    writeFileSync(args[2], placeList(bindings, given));
  return code;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
