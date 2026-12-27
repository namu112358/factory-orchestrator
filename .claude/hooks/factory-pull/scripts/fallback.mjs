// bot の名前で作れなかったことの印。スクリプトが置き、フックが読む（作れない環境で、gh まで止めないため）。
// リポジトリの中に置かないのは、スレッドが clone の 1 つ上で始まり、フックからはどの clone の PR か決めきれないため。

import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 直った後の PR が bot の名前に戻るよう、短く切る */
const LIFETIME_MS = 10 * 60_000;

/** @typedef {Record<string, string | undefined>} Env */

/**
 * 一時のディレクトリに置かないのは、ほかの利用者も書けることと、道具の中とフックで TMPDIR が違うことがあるため
 * （Bash のサンドボックス）
 * @param {Env} env
 */
const dirOf = (env) => env.FACTORY_PULL_STATE_DIR || join(homedir(), ".claude", "factory-pull");
/** @param {Env} env */
const fileOf = (env) =>
  join(dirOf(env), (env.CLAUDE_CODE_SESSION_ID || "none").replaceAll(/[^\w-]/gu, "_"));

/** @param {Env} env */
export function allowGh(env) {
  mkdirSync(dirOf(env), { recursive: true });
  writeFileSync(fileOf(env), "");
}

/** @param {Env} env */
export const forbidGh = (env) => rmSync(fileOf(env), { force: true });

/**
 * @param {Env} env
 * @param {number} now
 */
export function ghAllowed(env, now) {
  const stat = statSync(fileOf(env), { throwIfNoEntry: false });
  return stat !== undefined && now - stat.mtimeMs < LIFETIME_MS;
}
