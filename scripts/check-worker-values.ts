/**
 * 配りの前に、Worker の今の値の名前と、GitHub の環境から配る名前を突き合わせる（置き場は GitHub の環境だけ。docs/deploy.md）。
 *
 *   node --experimental-strip-types scripts/check-worker-values.ts <Worker の名前と種類の JSON> <配る名前の JSON>
 *
 * 1 つめは Cloudflare の Worker の設定の答えから名前と種類だけを写したもの（`[{ "name", "type" }]`。初めての配りは `[]`）。
 * 2 つめは scripts/render-wrangler-config.ts の `--names-out`。どちらも値は入っていない。外につながず、ファイルを読むだけ。
 * 人ごとの名前（ログイン名を含む）は、前置きだけを出す。
 *
 * 終わりの値: 0 は配ってよい。1 はファイルを読めない・引数が違う。
 * 2 は止める（必ず要る秘密の値がどこにも無い・Cloudflare にだけある変数があり、配ると消える）。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  bindingsOf,
  checkPlacement,
  displayEnvName,
  envNameRow,
  githubPlace,
  type ProvidedNames,
} from "../src/core/env-names.ts";

export type CheckResult = { code: 0 | 1 | 2; report: string };

const join = (names: readonly string[]): string =>
  [...new Set(names.map(displayEnvName))].join("・");

/** Cloudflare にだけある値を、GitHub の環境のどこに移すか（表の githubPlace で決まる） */
const moveTo = (name: string): string => {
  const row = envNameRow(name);
  if (row?.prefix)
    return `${displayEnvName(name)} → Secrets の ROUTINE_FIRE_PORTS_BY_LOGIN（ログイン名を鍵にした JSON）`;
  const place = row === undefined ? "Variables" : githubPlace(row);
  return `${displayEnvName(name)} → ${place} の WORKER_ENV_${displayEnvName(name)}`;
};

const namesOf = (value: unknown): ProvidedNames | null => {
  if (typeof value !== "object" || value === null) return null;
  const { vars, secrets } = value as { vars?: unknown; secrets?: unknown };
  const strings = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => typeof x === "string");
  return strings(vars) && strings(secrets) ? { vars, secrets } : null;
};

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
      `必ず要る秘密の値で、GitHub の環境にも Cloudflare にも無いもの（止める）: ${join(r.missingRequired)}。環境の Secrets に WORKER_ENV_<名前> として置く`,
    );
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
  const stop =
    r.missingRequired.length > 0 ||
    r.cloudflareOnlyVars.length > 0 ||
    r.secretsBlockingVars.length > 0;
  if (!stop && r.cloudflareOnlySecrets.length === 0)
    lines.push("置き場: GitHub の環境だけ（Cloudflare にだけある値は無い）");
  return { code: stop ? 2 : 0, report: lines.join("\n") };
}

const main = (): number => {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args.some((a) => a.startsWith("-"))) {
    console.error(
      "使い方: node --experimental-strip-types scripts/check-worker-values.ts <Worker の名前と種類の JSON> <配る名前の JSON>",
    );
    return 1;
  }
  const { code, report } = checkValues(
    readFileSync(args[0], "utf8"),
    readFileSync(args[1], "utf8"),
  );
  console.log(report);
  return code;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  }
}
