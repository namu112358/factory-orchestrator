// シェルのコマンドから、commit を送るもの（git push・gh stack の push・submit・sync）と、その前に HEAD を変えるものを、順に読む。
// 記録を貯めるためのもので、守りではない。読めない場所と ref は null にし、呼んだ側が決める。

import { homedir } from "node:os";
import { resolve } from "node:path";

/**
 * source は送る ref（変数を含めば、書いてあるまま）。args は `git switch` などの後の語
 * @typedef {{ dir: string | null } & ({ kind: "push", source: string | null } | { kind: "commit" } | { kind: "move", verb: string, args: string[] })} Step
 */

/** 本文や手順書に出てくるだけの push を読まない */
const HEREDOC = /(?<!<)<<-?[ \t]*(["']?)(\w+)\1((?:[^\w\n][^\n]*)?)\n(?:[^\n]*\n)*?[ \t]*\2(?=\n|$)/gu;
const TOKEN =
  /(?<skip>[ \t\r]+|#[^\n]*|&?\d*[<>]+[&|]?[ \t]*[^\s;&|()<>`]*)|(?<mark>[;&|\n()`])|(?<word>(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s;&|()<>`'"\\])+)/guy;
const QUOTED = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/gu;

/** @param {string} word */
const unquote = (word) =>
  word.replaceAll(
    QUOTED,
    (_, single, double, escaped) => single ?? double?.replaceAll(/\\([$`"\\])/gu, "$1") ?? escaped,
  );

/**
 * コマンドごとの語の並びと、その間の区切り。`(` と `)` で、`cd` の効く範囲が決まる
 * @param {string} text
 */
function commandsIn(text) {
  const source = text.replaceAll("\\\n", " ").replaceAll(HEREDOC, "$3");
  /** @type {string[]} */
  let words = [];
  /** @type {(string[] | string)[]} */
  const items = [words];
  for (const { groups } of source.matchAll(TOKEN)) {
    if (groups?.word) words.push(unquote(groups.word));
    if (groups?.mark) items.push(groups.mark, (words = []));
  }
  return items;
}

/** 頭に付いても、後ろのコマンドをそのまま動かす語（代入・予約語・包む語と、その選択肢・時間） */
const PREFIX =
  /^(?:\w+=[\s\S]*|if|then|else|elif|while|until|do|!|\{|time|env|command|builtin|exec|nohup|sudo|nice|timeout|-\S+|\d+[smhd]?)$/u;
const UNREADABLE = /[$*?]/u;
const HOME = /^~(?=\/|$)/u;
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
const COMMITS = new Set(["commit", "merge", "rebase", "cherry-pick", "revert", "am", "pull"]);
const MOVES = new Set(["switch", "checkout", "reset"]);
const STACK_PUSHES = new Set(["push", "submit", "sync"]);
const GIT_VALUES = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
const PUSH_VALUES = new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"]);
const PUSH_MANY = /^--(?:all|branches|mirror|tags)$/u;
const PUSH_NOTHING = /^(?:--delete|--dry-run|-[a-ce-mo-z]*[dn][a-z]*)$/u;

/**
 * @param {string | null} dir
 * @param {string} to
 */
function moved(dir, to) {
  const path = to.replace(HOME, () => homedir());
  if (path === "-" || UNREADABLE.test(path)) return null;
  return dir === null && !path.startsWith("/") ? null : resolve(dir ?? "/", path);
}

/**
 * 送る ref。名前から決められなければ null、何も送らないなら空
 * @param {string[]} args `git push` の後
 * @returns {(string | null)[]}
 */
function sourcesOf(args) {
  const given = args.filter((_, at) => !PUSH_VALUES.has(args[at - 1] ?? ""));
  if (given.some((arg) => PUSH_NOTHING.test(arg))) return [];
  if (given.some((arg) => PUSH_MANY.test(arg))) return [null];
  const [, ...specs] = given.filter((arg) => !arg.startsWith("-"));
  if (specs.length === 0) return ["HEAD"];
  return specs
    .map((spec) => spec.replace(/^\+/u, "").split(":")[0] ?? "")
    .filter((source) => source !== "");
}

/**
 * git の全体の選択肢を読み、動作と、その場所を返す
 * @param {string[]} args
 * @param {string | null} from
 */
function gitCall(args, from) {
  let dir = from;
  let at = 0;
  while (args[at]?.startsWith("-")) {
    const option = args[at] ?? "";
    if (option === "-C") dir = moved(dir, args[at + 1] ?? "");
    if (/^--(?:git-dir|work-tree)/u.test(option)) dir = null;
    at += GIT_VALUES.has(option) ? 2 : 1;
  }
  return { verb: args[at] ?? "", rest: args.slice(at + 1), dir };
}

/**
 * `bash -c`・`eval` の中のコマンド
 * @param {string} name
 * @param {string[]} args
 */
function scriptOf(name, args) {
  if (name === "eval") return args.join(" ");
  const at = SHELLS.has(name) ? args.findIndex((arg) => /^-[a-z]*c$/u.test(arg)) : -1;
  return at === -1 ? "" : (args[at + 1] ?? "");
}

class Finder {
  /** @type {Step[]} */
  steps = [];

  /**
   * @param {string} text
   * @param {string | null} start
   * @param {number} depth
   */
  read(text, start, depth) {
    /** @type {(string | null)[]} `( … )` の外の場所 */
    const outer = [];
    let dir = start;
    for (const item of commandsIn(text)) {
      if (item === "(") outer.push(dir);
      else if (item === ")") dir = outer.length > 0 ? (outer.pop() ?? null) : dir;
      else if (typeof item !== "string") dir = this.command(item, dir, depth);
    }
  }

  /**
   * @param {string[]} words
   * @param {string | null} dir
   * @param {number} depth
   * @returns {string | null} 終わった後の場所
   */
  command(words, dir, depth) {
    const start = words.findIndex((word) => !PREFIX.test(word));
    const [path = "", ...args] = start === -1 ? [] : words.slice(start);
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (name === "popd") return null;
    if (name === "cd" || name === "pushd") {
      return moved(dir, args.find((arg) => !/^-./u.test(arg)) ?? "~");
    }
    if (name === "git") this.git(args, dir);
    else if (STACK_PUSHES.has(stackVerb(name, args))) this.steps.push({ kind: "push", dir, source: "HEAD" });
    else if (depth < 3) this.read(scriptOf(name, args), dir, depth + 1);
    return dir;
  }

  /**
   * @param {string[]} args
   * @param {string | null} from
   */
  git(args, from) {
    const { verb, rest, dir } = gitCall(args, from);
    if (verb === "push")
      for (const source of sourcesOf(rest)) this.steps.push({ kind: "push", dir, source });
    if (COMMITS.has(verb)) this.steps.push({ kind: "commit", dir });
    if (MOVES.has(verb)) this.steps.push({ kind: "move", dir, verb, args: rest });
  }
}

/**
 * @param {string} name
 * @param {string[]} args
 */
function stackVerb(name, args) {
  if (name === "gh-stack") return args[0] ?? "";
  return name === "gh" && args[0] === "stack" ? (args[1] ?? "") : "";
}

/**
 * @param {string} command
 * @param {string} cwd
 * @returns {Step[]}
 */
export function stepsIn(command, cwd) {
  const finder = new Finder();
  finder.read(command, cwd, 0);
  return finder.steps;
}
