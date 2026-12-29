// この出来事が、どの clone のものかを決める。違うリポジトリの決まりで、関係の無い操作を断らないため。

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export const SETTINGS = ".claude/settings.json";
/** Worker に聞かずに動かすリポジトリ（FACTORY_WORKER_URL の無い環境でも、開発の検査を効かせるため） */
const OWN = "namu112358/factory-orchestrator";
/** 直の URL と、クラウドのセッションの代理越しの URL。別のホストの、同じ名前のリポジトリを動かさない */
const REMOTES = [
  /^(?:https:\/\/(?:[^@/?#\\]*@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])(?<name>[\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u,
  /^http:\/\/(?:[^@/?#\\]*@)?127\.0\.0\.1:\d+\/git\/(?<name>[\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u,
];

/**
 * @param {string} dir
 * @param {string[]} args
 */
export function git(dir, args) {
  const result = spawnSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * dir と、すぐ下の clone。道具を使うたびに走るので、clone でないディレクトリでは git を起こさない
 * @param {string} dir
 */
const withChildren = (dir) => [
  dir,
  ...readdirSync(dir)
    .map((name) => join(dir, name))
    .filter((child) => existsSync(join(child, ".git"))),
];

/** @typedef {{ top: string, repository: string }} Clone */

/** @param {string} url */
export function repositoryOf(url) {
  for (const form of REMOTES) {
    const name = form.exec(url)?.groups?.name;
    if (name !== undefined) return name;
  }
  return null;
}

/**
 * @param {string} dir
 * @returns {Clone | null} dir が、settings.json のある GitHub の clone の中なら、その一番上
 */
export function cloneAt(dir) {
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (top === null || !existsSync(join(top, SETTINGS))) return null;
  const repository = repositoryOf(git(top, ["remote", "get-url", "origin"]) ?? "");
  return repository === null ? null : { top, repository };
}

/**
 * スレッドは clone の 1 つ上で始まるので、すぐ下も探す
 * @param {string[]} starts
 * @returns {Clone[]} 今の場所に近い順
 */
export function findClones(starts) {
  const found = new Map();
  for (const dir of starts.filter((start) => existsSync(start)).flatMap(withChildren)) {
    const clone = cloneAt(dir);
    if (clone !== null && !found.has(clone.top)) found.set(clone.top, clone);
  }
  return [...found.values()];
}

/** @param {Clone} clone */
export const isOwn = ({ repository }) => repository.toLowerCase() === OWN;

/** 引用符の中では区切らない。シェルの完全な読み手ではない（守りではなく、相手を選ぶための目安） */
const TOKENS = /"(?:\\.|[^"\\])*"|'[^']*'|[\n;|&()]|[^\s"';|&()]+/gu;
const SEPARATOR = /^[\n;|&()]$/u;
const ASSIGNMENT = /^\w+=/u;

/**
 * @param {string} command
 * @returns {string[][]} 単純なコマンドごとの語（引用符は外す）
 */
function commandsOf(command) {
  /** @type {string[][]} */
  const found = [[]];
  for (const token of command.replaceAll("\\\n", " ").match(TOKENS) ?? []) {
    if (SEPARATOR.test(token)) found.push([]);
    else found.at(-1)?.push(token.replace(/^(["'])(.*)\1$/su, "$2"));
  }
  return found
    .map((words) => words.slice(words.findIndex((word) => !ASSIGNMENT.test(word))))
    .filter(({ length }) => length > 0);
}

/**
 * @param {string} from
 * @param {string | undefined} to
 * @returns {string | null} 変数などで、場所を読めなければ null
 */
function placeOf(from, to = "~") {
  const place = resolve(from, to.replace(/^~(?=\/|$)/u, homedir()));
  return existsSync(place) ? place : null;
}

/**
 * gh・curl の相手の名前（`-R o/app`・`repos/o/app/…`・URL）
 * @param {string[]} words
 * @param {Clone[]} clones
 */
const namedIn = (words, clones) =>
  /^(?:gh|curl)$/u.test(words[0] ?? "")
    ? clones.filter(({ repository }) =>
        words.some((word) => `/${word.toLowerCase()}/`.includes(`/${repository.toLowerCase()}/`)),
      )
    : [];

/**
 * 1 つのコマンドが場所を名指ししていれば、その語
 * @param {string[]} words
 */
function pointedBy(words) {
  if (words[0] === "cd") return { moves: true, to: words.slice(1).find((word) => !word.startsWith("-")) };
  const flag = words[0] === "git" ? words.indexOf("-C") : -1;
  return flag === -1 ? null : { moves: false, to: words[flag + 1] };
}

/**
 * @param {string[]} words
 * @param {Clone[]} here
 * @param {Clone[]} clones
 */
function actsOn(words, here, clones) {
  const named = namedIn(words, clones);
  const near = named.filter((clone) => here.includes(clone));
  return [near, named].find(({ length }) => length > 0) ?? here;
}

/**
 * コマンドが触る clone。`git -C`、gh の相手の名前、`cd` した先の順に見る
 * @param {string} command
 * @param {string} cwd
 * @param {Clone[]} clones
 * @returns {Clone[]}
 */
function touchedBy(command, cwd, clones) {
  const at = (/** @type {string} */ dir) => {
    const top = git(dir, ["rev-parse", "--show-toplevel"]);
    return clones.filter((clone) => clone.top === top);
  };
  const touched = [];
  let place = { dir: cwd, here: at(cwd) };
  for (const words of commandsOf(command)) {
    const pointed = pointedBy(words);
    const dir = pointed === null ? place.dir : placeOf(place.dir, pointed.to);
    if (dir === null) touched.push(...mentionedIn(command, clones));
    else if (pointed === null) touched.push(...actsOn(words, place.here, clones));
    else if (pointed.moves) place = { dir, here: at(dir) };
    else touched.push(...at(dir));
  }
  return [...new Set(touched)];
}

/**
 * 場所を読めないときは、名前の出てくる clone のどれもが、相手でありうる
 * @param {string} command
 * @param {Clone[]} clones
 */
function mentionedIn(command, clones) {
  const names = new Set(command.toLowerCase().split(/[^\w.-]+/u));
  return clones.filter(({ top }) => names.has(basename(top).toLowerCase()));
}

/**
 * @param {Clone[]} clones
 * @returns {Clone[]} 同じリポジトリの clone がいくつもあれば、近い 1 つ
 */
const onePerRepository = (clones) => [
  ...new Map(clones.toReversed().map((clone) => [clone.repository.toLowerCase(), clone])).values(),
];

/**
 * @param {any} input
 * @param {Clone[]} clones 今の場所に近い順
 * @returns {Clone[]}
 */
function concerned(input, clones) {
  const cwd = existsSync(input.cwd ?? "") ? input.cwd : null;
  const command = input.tool_input?.command;
  if (cwd !== null && typeof command === "string") return touchedBy(command, cwd, clones);
  const top = cwd === null ? null : git(cwd, ["rev-parse", "--show-toplevel"]);
  // 場所の分からない出来事（clone の外での、コマンドでない道具や Stop）は、どの clone のものでもありうる
  return top === null ? onePerRepository(clones) : clones.filter((clone) => clone.top === top);
}

/**
 * フックを動かす候補
 * @param {any} input
 * @param {Clone[]} clones 今の場所に近い順
 * @param {string | null} head レビュー役が見た commit。あれば、それを持つ clone だけ
 * @returns {Clone[]}
 */
export function candidates(input, clones, head) {
  if (head !== null) {
    const seen = clones.find(({ top }) => git(top, ["cat-file", "-e", `${head}^{commit}`]) !== null);
    return seen === undefined ? [] : [seen];
  }
  // OWN のフックは、送る場所を自分で見分けるので、どこでの操作でも動かす
  const own = clones.find(isOwn);
  const others = clones.filter((clone) => !isOwn(clone));
  return [...(own === undefined ? [] : [own]), ...concerned(input, others)];
}
