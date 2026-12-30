// リポジトリの一番上の宣言（local-ci.json）を読む。プラグインとして単独で配るので、node: のほかと、この置き場の外を import しない。

import { readFileSync } from "node:fs";
import { join } from "node:path";

export const FILE = "local-ci.json";

/**
 * version を書かない道具は、command が 0 で終わることだけを見る
 * @typedef {{ command: string, version?: string }} Tool
 * after は順番だけを表す（先の検査が落ちても流す）。jobs は、同じ検査をする CI のジョブの名前
 * @typedef {{ id: string, command: string, after: string[], jobs: string[], tools: string[] }} Check
 * @typedef {{ tools: Record<string, Tool>, checks: Check[] }} Declaration
 */

/** 宣言か、渡した値の誤り。検査の不合格と分ける */
export class InputError extends Error {}

/**
 * @param {unknown} ok
 * @param {string} message
 */
function must(ok, message) {
  if (!ok) throw new InputError(`${FILE}: ${message}`);
}

/** @param {unknown} value */
const isText = (value) => typeof value === "string" && value !== "";
/** @param {unknown} value */
const isTexts = (value) => Array.isArray(value) && value.every(isText);
/** @param {unknown} value */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 桁ごとに比べるので、数字と点だけにする
 * @param {unknown} value
 */
const isVersion = (value) =>
  typeof value === "string" && value.split(".").every((part) => /^\d+$/u.test(part));

/**
 * @param {string} name
 * @param {any} tool
 */
function checkTool(name, tool) {
  must(isText(tool?.command), `道具 ${name} に command が無い`);
  const { version } = tool;
  must(
    version === undefined || isVersion(version),
    `道具 ${name} の version は「26」「1.7.12」の形で書く`,
  );
}

/**
 * @param {any} check
 * @param {Set<string>} earlier
 * @param {Record<string, Tool>} tools
 */
function checkCheck(check, earlier, tools) {
  must(isText(check?.id) && isText(check.command), "id か command の無い検査がある");
  const { id } = check;
  must(!earlier.has(id), `検査 ${id} が 2 つある`);
  for (const key of ["after", "jobs", "tools"])
    must(isTexts(check[key]), `検査 ${id} の ${key} は、文字列の配列で書く`);
  // 前に書いたものだけを指させると、輪にならない
  for (const name of check.after)
    must(earlier.has(name), `検査 ${id} の after の ${name} が、それより前に無い`);
  for (const name of check.tools)
    must(Object.hasOwn(tools, name), `検査 ${id} の道具 ${name} が tools に無い`);
}

/**
 * @param {string} text
 * @returns {Declaration}
 */
export function parseDeclaration(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new InputError(`${FILE} を JSON として読めない: ${error}`);
  }
  must(isRecord(value?.tools), "tools が無い");
  must(Array.isArray(value.checks) && value.checks.length > 0, "checks が無い");
  for (const [name, tool] of Object.entries(value.tools)) checkTool(name, tool);
  const earlier = new Set();
  for (const check of value.checks) {
    checkCheck(check, earlier, value.tools);
    earlier.add(check.id);
  }
  return value;
}

/**
 * @param {string} root
 * @returns {Declaration | null} 宣言のファイルが無ければ null
 */
export function readDeclaration(root) {
  let text;
  try {
    text = readFileSync(join(root, FILE), "utf8");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return null;
    throw error;
  }
  return parseDeclaration(text);
}
