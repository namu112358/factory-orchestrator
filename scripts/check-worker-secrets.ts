/**
 * 配りの前に、Worker に必ず要る秘密の値がそろっているかを確かめる道具（Issue #350）。
 *
 *   npx wrangler secret list -c wrangler.deploy.local.jsonc --format json > secret-names.json
 *   node --experimental-strip-types scripts/check-worker-secrets.ts secret-names.json
 *
 * 渡すのは `wrangler secret list` の答え（名前と種類だけ。値は入っていない）。この道具は外につながず、ファイルを読むだけ。
 * 判定は src/core/env-names.ts（secretNamesOfList・missingSecrets）。出すのは表にある名前だけで、答えのほかの項目は出さない。
 * 配りのワークフロー（.github/workflows/deploy.yml の estimate）が、マイグレーションを当てる前に流す。
 *
 * 終わりの値: 0 は必ず要るものがそろう（機能を使うときだけ要るものが欠けていれば、名前を出すだけ）。
 * 1 は答えを読めない・引数が違う。2 は必ず要るものが欠けている。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ENV_NAMES, missingSecrets, secretNamesOfList } from "../src/core/env-names.ts";

export type CheckResult = { code: 0 | 1 | 2; report: string };

const join = (names: readonly string[]): string => names.join("・");

/**
 * `wrangler secret list` に出るのは秘密の値だけ。ダッシュボードで変数（平文）として置いた名前は出ないので、
 * 機能を使うときだけ要るものは、無いと出ても置いてあることがある。Worker が読めているかは GET /state の missingEnv で見る。
 */
export const OPTIONAL_NOTE =
  "（ダッシュボードの変数（平文）として置いた名前は、この一覧に出ない。Worker が読めているかは GET /state の missingEnv で確かめる）";

/** `wrangler secret list` の答えの文字列から、確かめの結果と、ジョブのまとめに出す文を作る */
export function checkSecrets(text: string): CheckResult {
  const present = secretNamesOfList(text);
  if (present === null) {
    return {
      code: 1,
      report: "wrangler secret list の答えを読めない（名前の一覧の JSON でない）",
    };
  }
  const missing = missingSecrets(present);
  const requiredCount = ENV_NAMES.filter(
    (row) => row.kind === "secret" && row.need === "required" && !row.prefix,
  ).length;
  const lines: string[] = [];
  if (missing.required.length > 0) {
    lines.push(`必ず要る秘密の値で、Worker に無いもの: ${join(missing.required)}`);
  } else {
    lines.push(`必ず要る秘密の値: そろっている（${requiredCount} 個）`);
  }
  if (missing.optional.length > 0) {
    lines.push(
      `機能を使うときだけ要る秘密の値で、Worker に無いもの（止めない）: ${join(missing.optional)}`,
      OPTIONAL_NOTE,
    );
  } else {
    lines.push("機能を使うときだけ要る秘密の値: すべてある");
  }
  return { code: missing.required.length > 0 ? 2 : 0, report: lines.join("\n") };
}

const main = (): number => {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0].startsWith("-")) {
    console.error(
      "使い方: node --experimental-strip-types scripts/check-worker-secrets.ts <wrangler secret list の答えのファイル>",
    );
    return 1;
  }
  const { code, report } = checkSecrets(readFileSync(args[0], "utf8"));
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
