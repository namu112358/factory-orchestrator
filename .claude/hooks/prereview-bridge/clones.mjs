// この出来事が、どの clone のものかを決める。違うリポジトリの決まりで、関係の無い操作を断らないため。
// 今の場所（先頭の `cd` の先）の clone は、リポジトリのフックと同じに、いつも動かす。コマンドから読めた相手は足すだけで、
// 読み違えても、今の場所の守りが黙って抜けないようにする。決められないものは、相手でありうる clone のどれも動かす。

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

/** clone してきた中身に普通のファイルとして置かれた bare リポジトリを読まない（その config で、origin を偽れるため） */
const NO_EMBEDDED = ["-c", "safe.bareRepository=explicit"];

/**
 * @param {string} dir
 * @param {string[]} args
 */
export function git(dir, args) {
  const result = spawnSync("/usr/bin/git", [...NO_EMBEDDED, ...args], { cwd: dir, encoding: "utf8" });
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
 * 人かセッションが clone したものか。submodule と、中身に置かれた bare リポジトリは、origin をリポジトリの中身が
 * 決めるので、入っているリポジトリを名乗れる
 * @param {string} top
 */
function isCloned(top) {
  // 1 行めは、submodule のときだけ出る、親の場所
  const lines = git(top, ["rev-parse", "--show-superproject-working-tree", "--git-common-dir"])?.split("\n") ?? [];
  const names = resolve(top, lines[0] ?? "").split("/");
  // 親の索引から外れた submodule も、`.git/modules/` の下にある
  const isInside = names.slice(0, -1).includes(".git");
  return lines.length === 1 && !isInside && existsSync(join(top, ".git"));
}

/**
 * @param {string} dir
 * @returns {Clone | null} dir が、settings.json のある GitHub の clone の中なら、その一番上
 */
export function cloneAt(dir) {
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (top === null || !existsSync(join(top, SETTINGS)) || !isCloned(top)) return null;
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

/** 先頭の `cd <場所>`。`||` や `|` の前では、後ろに効かない */
const LEADING_CD = /^\s*cd[ \t]+(?<place>"[^"]+"|'[^']+'|[^\s"';|&()-][^\s"';|&()]*)[ \t]*(?:&&|;|\n)/u;
/** 引用符の中では区切らない */
const TOKENS = /"(?:\\.|[^"\\])*"|'[^']*'|[\n;|&]|[^\s"';|&]+/gu;
const SEPARATOR = /^[\n;|&]$/u;
const ASSIGNMENT = /^(?!GIT_|GH_REPO)\w+=/u;
const CALLS_GITHUB = /^(?:gh|curl)$/u;
/** git・gh・curl でないコマンド（bash -c・env・if・pushd など）の語にあれば、中で別の場所を触りうるもの */
const HIDDEN = /(?<![\w-])(?:cd|pushd|popd|git|gh|curl|push|GH_REPO|GIT_DIR|GIT_WORK_TREE)(?![\w-])/u;
/** 別の場所のコマンドを中で動かす・変数で渡す・場所を `-C` のほかで渡す書き方 */
const UNREADABLE = /[()`$]|(?:^|\s)--(?:git-dir|work-tree)/u;
/** 語の途中の引用符（引用符の中を `"` 1 字に縮めた後の形） */
const JOINED_QUOTE = /[^\s;|&=]"|"[^\s;|&]/u;

/** @param {string} word */
const unquote = (word) => word.replace(/^(["'])(.*)\1$/su, "$2");

/**
 * @param {string} command
 * @returns {string[][]} 単純なコマンドごとの語（引用符と、頭の変数の代入は外す）
 */
function commandsOf(command) {
  /** @type {string[][]} */
  const found = [[]];
  for (const token of command.match(TOKENS) ?? []) {
    if (SEPARATOR.test(token)) found.push([]);
    else if (found.at(-1)?.length !== 0 || !ASSIGNMENT.test(token)) {
      found.at(-1)?.push(unquote(token));
    }
  }
  return found.filter(({ length }) => length > 0);
}

/**
 * @param {string} from
 * @param {string} to
 * @returns {string | null} 変数などで、場所を読めなければ null
 */
function placeOf(from, to) {
  const place = resolve(from, to.replace(/^~(?=\/|$)/u, homedir()));
  return existsSync(place) ? place : null;
}

/** gh・curl の相手の名前（`-R o/app`・`--repo=o/app`・`repos/o/app/…`・URL） */
const NAMED = [
  /(?:^|\s)(?:-R|--repo)[=\s]*(?:github\.com\/)?(?<name>[\w.-]+\/[\w.-]+)/gu,
  /(?:^|[\s/])(?:repos|github\.com)\/(?<name>[\w.-]+\/[\w.-]+)/gu,
];
/** 相手を、名前の形でなく受ける口 */
const BY_ID = /^(?:graphql$|\/?repositories\/)/u;

/**
 * @param {string} name
 * @param {Clone[]} clones
 */
const named = (name, clones) =>
  clones.filter(({ repository }) => repository.toLowerCase() === name.toLowerCase().replace(/\.git$/u, ""));

/** @param {string} dir */
const isOutside = (dir) => git(dir, ["rev-parse", "--show-toplevel"]) === null;

/**
 * その場所の clone。始めた場所のすぐ下に無いもの（worktree・深い所の clone）も、その場所から引く
 * @param {string} dir
 */
function cloneOnly(dir) {
  const clone = cloneAt(dir);
  return clone === null ? [] : [clone];
}

/**
 * gh・curl の相手。題や本文に出てくるだけの名前を拾わないよう、空白のある語は見ない
 * @param {string[]} words
 * @param {Clone[]} here
 * @param {boolean} outside 今の場所が、どのリポジトリの中でもないか
 * @param {Clone[]} clones
 * @returns {Clone[] | null}
 */
function calledBy(words, here, outside, clones) {
  if (words.some((word) => BY_ID.test(word))) return null;
  const line = words.filter((word) => !/\s/u.test(word)).join(" ");
  const names = NAMED.flatMap((form) => [...line.matchAll(form)]).map(({ groups }) => groups?.name ?? "");
  if (names.length === 0 && outside) return null;
  return names.flatMap((name) => (named(name, here).length > 0 ? [] : named(name, clones)));
}

/**
 * @param {string[]} words git の後ろの語
 * @param {string} dir
 * @returns {string | null} git が動く場所。読めなければ null
 */
function gitPlace(words, dir) {
  const flags = words.filter((word) => word === "-C").length;
  if (flags === 0) return dir;
  return flags === 1 ? placeOf(dir, words[words.indexOf("-C") + 1] ?? "") : null;
}

/**
 * 1 つのコマンドが触る、今の場所のほかの clone
 * @param {string[]} words
 * @param {string} dir
 * @param {Clone[]} here
 * @param {Clone[]} clones
 * @returns {Clone[] | null} 決められなければ null
 */
function actsOn([name = "", ...rest], dir, here, clones) {
  if (CALLS_GITHUB.test(name)) return calledBy(rest, here, isOutside(dir), clones);
  if (name !== "git") return [name, ...rest].some((word) => HIDDEN.test(word)) ? null : [];
  const place = gitPlace(rest, dir);
  return place === null ? null : cloneOnly(place);
}

/** @param {string} command */
function isReadable(command) {
  // 置き換えの無い引用符の中の括弧（題や本文）は動かない
  const bare = command.replaceAll(/'[^']*'|"[^"`$\\]*"/gu, '"');
  return !UNREADABLE.test(bare) && !JOINED_QUOTE.test(bare);
}

/**
 * 先頭の `cd` の先と、その後ろのコマンド
 * @param {string} command
 * @param {string} cwd
 * @returns {{ dir: string, rest: string } | null} 場所か形を読めなければ null
 */
function startOf(command, cwd) {
  const cd = LEADING_CD.exec(command);
  const dir = cd === null ? cwd : placeOf(cwd, unquote(cd.groups?.place ?? ""));
  const rest = command.slice(cd?.[0].length ?? 0).replaceAll(/\d?>&\d/gu, " ");
  return dir === null || !isReadable(rest) ? null : { dir, rest };
}

/**
 * 1 つだけの `git -C <場所>` は、今の場所を触らない
 * @param {string[][]} commands
 */
const isElsewhere = ([only, ...more]) => more.length === 0 && only?.[0] === "git" && only.includes("-C");

/**
 * 素直に読める形（先頭の `cd <場所>`、直の `git -C`、gh の相手の名前）のコマンドの相手
 * @param {string} command
 * @param {string} cwd
 * @param {Clone[]} clones
 * @returns {Clone[] | null} 決められなければ null
 */
function readTargets(command, cwd, clones) {
  const start = startOf(command, cwd);
  if (start === null) return null;
  const here = cloneOnly(start.dir);
  const commands = commandsOf(start.rest);
  const targets = commands.map((words) => actsOn(words, start.dir, here, clones));
  if (targets.includes(null)) return null;
  return [...(isElsewhere(commands) ? [] : here), ...targets.flatMap((target) => target ?? [])];
}

/**
 * 相手を決められないコマンドの、相手でありうるもの: 今の場所の clone と、場所か名前の出てくる clone。どれも無ければ全部
 * @param {string} command
 * @param {string} cwd
 * @param {Clone[]} clones
 */
function possibleTargets(command, cwd, clones) {
  const words = [...new Set(command.split(/[\s"'`;|&()=]+/u))].filter(Boolean);
  const places = words.map((word) => placeOf(cwd, word)).filter((place) => place !== null);
  const parts = new Set(words.flatMap((word) => word.toLowerCase().split("/")));
  const mentioned = clones.filter(
    ({ top, repository }) =>
      parts.has(basename(top).toLowerCase()) || command.toLowerCase().includes(repository.toLowerCase()),
  );
  const possible = [...cloneOnly(cwd), ...places.flatMap(cloneOnly), ...mentioned];
  return possible.length > 0 ? possible : clones;
}

/**
 * @param {Clone[]} clones
 * @returns {Clone[]} 同じリポジトリの clone がいくつもあれば、近い 1 つ
 */
const onePerRepository = (clones) => [
  ...new Map(clones.toReversed().map((clone) => [clone.repository.toLowerCase(), clone])).values(),
];

/**
 * コマンドでない出来事の相手
 * @param {any} toolInput
 * @param {string | null} cwd
 * @param {Clone[]} clones
 */
function eventTargets({ owner, repo }, cwd, clones) {
  // GitHub の MCP の道具は、相手を引数で受ける
  if (owner && repo) return onePerRepository(named(`${owner}/${repo}`, clones));
  // 場所の分からない出来事（clone の外での、コマンドでない道具や Stop）は、どの clone のものでもありうる
  return cwd === null || isOutside(cwd) ? onePerRepository(clones) : cloneOnly(cwd);
}

/**
 * @param {any} input
 * @param {Clone[]} clones 今の場所に近い順
 * @returns {Clone[]}
 */
function concerned(input, clones) {
  const cwd = existsSync(input.cwd ?? "") ? input.cwd : null;
  const toolInput = input.tool_input ?? {};
  if (cwd === null || typeof toolInput.command !== "string") return eventTargets(toolInput, cwd, clones);
  const command = toolInput.command.replaceAll("\\\n", " ");
  return readTargets(command, cwd, clones) ?? possibleTargets(command, cwd, clones);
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
    // 入っていない fork も同じ commit を持ちうるので、1 つに決めず、入っているかの確認に任せる
    return clones.filter(({ top }) => git(top, ["cat-file", "-e", `${head}^{commit}`]) !== null);
  }
  // OWN のフックは、送る場所を自分で見分けるので、どこでの操作でも、近い 1 つを動かす
  const own = clones.find(isOwn);
  const targets = concerned(input, clones).filter((clone) => !isOwn(clone));
  const all = own === undefined ? targets : [own, ...targets];
  return [...new Map(all.map((clone) => [clone.top, clone])).values()];
}
