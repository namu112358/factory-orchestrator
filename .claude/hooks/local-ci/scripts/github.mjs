// 手元の検査の記録を、PR のコメントに書く（gh の資格で）。

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

const PER_PAGE = 100;
/** PATH から探さない（依存が置いた同じ名前のコマンドを動かさない）。順は、クラウドと Intel の Mac・Linux・Apple の Mac */
const PLACES = ["/usr/local/bin/gh", "/usr/bin/gh", "/opt/homebrew/bin/gh"];

/** @typedef {(args: string[], body?: string) => Promise<any>} Api 失敗したら投げる */

/**
 * @param {AbortSignal} signal
 * @returns {Api}
 */
export const ghApi = (signal) => async (args, body) => {
  const gh = PLACES.find((place) => existsSync(place));
  if (gh === undefined) throw new Error("gh が無い");
  const input = body === undefined ? [] : ["-F", "body=@-"];
  const running = promisify(execFile)(gh, ["api", ...args, ...input], {
    signal,
    maxBuffer: 64 * 1024 * 1024,
  });
  // gh が読む前に終わったときの失敗は、下の await が知らせる
  running.child.stdin?.on("error", () => {});
  running.child.stdin?.end(body);
  return JSON.parse((await running).stdout);
};

/**
 * commit の入った、開いている PR。積んだ PR ではいくつもあるので、番号の小さいほうに決める
 * @param {Api} api
 * @param {string} name
 * @param {string} sha
 * @returns {Promise<number | undefined>}
 */
export async function pullOf(api, name, sha) {
  /** @type {{ number: number, state: string }[]} */
  const pulls = await api([`repos/${name}/commits/${sha}/pulls?per_page=${PER_PAGE}`]);
  const open = pulls.filter(({ state }) => state === "open").map(({ number }) => number);
  return open.toSorted((a, b) => a - b).at(0);
}

/**
 * 印で始まるコメントを書き直す。無ければ作る
 * @param {Api} api
 * @param {{ name: string, pull: number }} to
 * @param {{ marker: string, body: string }} comment
 */
export async function writeComment(api, { name, pull }, { marker, body }) {
  for (let page = 1; ; page += 1) {
    /** @type {{ id: number, body?: string }[]} */
    const comments = await api([
      `repos/${name}/issues/${pull}/comments?per_page=${PER_PAGE}&page=${page}`,
    ]);
    const mine = comments.find((comment) => comment.body?.startsWith(marker));
    if (mine !== undefined)
      return api(["-X", "PATCH", `repos/${name}/issues/comments/${mine.id}`], body);
    if (comments.length < PER_PAGE)
      return api(["-X", "POST", `repos/${name}/issues/${pull}/comments`], body);
  }
}
