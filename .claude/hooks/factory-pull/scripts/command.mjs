// シェルのコマンドから、GitHub の PR を作る gh と、その作る先を読む。
// 守りではなく案内のためなので、変数の中身までは追わない。読めない先は、読めないと答える（今の場所の話にすり替えない）。

import { homedir } from "node:os";
import { resolve } from "node:path";

/** @typedef {{ name: string } | { dir: string } | { unreadable: true }} Target 名指しの owner/name か、clone の場所 */

const HEREDOC = /(?<!<)<<-?\s*(?<quote>["']?)(?<end>\w+)\k<quote>/u;

/**
 * ヒアドキュメントの中身（PR の本文や手順書）を除く
 * @param {string} command
 */
function withoutHeredocs(command) {
  /** @type {string | undefined} */
  let end;
  const kept = [];
  for (const line of command.split("\n")) {
    if (end === undefined) {
      kept.push(line);
      end = HEREDOC.exec(line)?.groups?.end;
    } else if (line.trim() === end) end = undefined;
  }
  return kept.join("\n");
}

const SEPARATORS = ";&|\n`";
/** 語の頭になる字 */
const WORD = /[^\s;&|`()#]/u;
/** `$( … )` の答えの代わりに語に入れる。変数と同じく、読めない語になる */
const UNKNOWN = "$";

/** 引用符と `( … )` を読み、コマンドごとの語の並びにする。`(` と `)` は、`cd` の効く範囲を見るために残す */
class Reader {
  /** @type {(string[] | "(" | ")")[]} */
  items = [];
  at = 0;

  /** @param {string} text */
  constructor(text) {
    this.text = text;
  }

  /** `)` か終わりまで */
  list() {
    /** @type {string[]} */
    let words = [];
    const flush = () => {
      if (words.length > 0) this.items.push(words);
      words = [];
    };
    while (this.at < this.text.length && this.text[this.at] !== ")") {
      const char = this.text[this.at] ?? "";
      if (SEPARATORS.includes(char)) flush();
      if (WORD.test(char)) words.push(this.word());
      else this.skip(char);
    }
    flush();
  }

  /**
   * 語でない所を 1 つ進める
   * @param {string} char
   */
  skip(char) {
    if (char === "#") this.skipLine();
    else if (char === "(") this.group();
    else this.at++;
  }

  done() {
    if (this.text[this.at] === ")") this.at++;
    return this.at >= this.text.length;
  }

  group() {
    this.at++;
    this.items.push("(");
    this.list();
    this.items.push(")");
    this.at++;
  }

  skipLine() {
    const end = this.text.indexOf("\n", this.at);
    this.at = end === -1 ? this.text.length : end;
  }

  word() {
    let word = "";
    while (this.at < this.text.length && !/[\s;&|`()]/u.test(this.text[this.at] ?? ""))
      word += this.piece();
    return word;
  }

  /** 語の中の 1 かたまり */
  piece() {
    const char = this.text[this.at];
    if (char === "'") return this.single();
    if (char === '"') return this.double();
    return this.plain();
  }

  single() {
    const start = this.at + 1;
    const end = this.text.indexOf("'", start);
    this.at = end === -1 ? this.text.length : end + 1;
    return this.text.slice(start, end === -1 ? undefined : end);
  }

  double() {
    let word = "";
    this.at++;
    while (this.at < this.text.length && this.text[this.at] !== '"') word += this.plain();
    this.at++;
    return word;
  }

  /** 逃がした字・`$( … )`・ただの 1 字 */
  plain() {
    if (this.text.startsWith("$(", this.at)) {
      this.at++;
      this.group();
      return UNKNOWN;
    }
    if (this.text[this.at] === "\\") this.at++;
    return this.text[this.at++] ?? "";
  }
}

const ASSIGNMENT = /^\w+=/u;
const PREFIXES = new Set(["if", "then", "else", "do", "!", "{", "time", "env", "command", "exec"]);

/**
 * 頭の代入と予約語を分ける
 * @param {string[]} words
 */
function splitPrefix(words) {
  const start = words.findIndex((word) => !ASSIGNMENT.test(word) && !PREFIXES.has(word));
  const at = start === -1 ? words.length : start;
  return { prefix: words.slice(0, at), rest: words.slice(at) };
}

/**
 * 選択肢の値（`-R x`・`-Rx`・`--repo x`・`--repo=x`）。無ければ undefined
 * @param {string[]} words
 * @param {string} short
 * @param {string} long
 */
function optionOf(words, short, long) {
  // 値を取らない短い選択肢は、前にまとめて付くことがある（`-dR x`）
  const last = new RegExp(String.raw`^(?:-[defiw]*${short}|--${long})$`, "u");
  const at = words.findIndex((word) => last.test(word));
  if (at !== -1) return words[at + 1] ?? "";
  const joined = new RegExp(String.raw`^(?:-[defiw]*${short}|--${long}=)=?(?<value>\S+)$`, "u");
  return words.map((word) => joined.exec(word)?.groups?.value).find((value) => value !== undefined);
}

const API_BODY = /^(?:-f|-F|--field|--raw-field|--input)(?:=|$)|^-[fF]\S/u;
const API_PULLS =
  /^(?:https:\/\/api\.github\.com)?\/?repos\/(?<name>[^/\s]+\/[^/\s]+)\/pulls(?:\?|$)/u;
/** gh が、今の場所のリポジトリに置き換える印 */
const API_HERE = /^(?:\{owner\}|:owner)\//u;
const REPOSITORY = /^(?:https?:\/\/)?(?:[\w.-]+\/)?(?<name>[\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u;

/**
 * @param {string | undefined} named 名指し（無ければ undefined）
 * @param {string | null} dir 今の場所（読めなければ null）
 * @returns {Target}
 */
function targetOf(named, dir) {
  if (named === undefined) return dir === null ? { unreadable: true } : { dir };
  const name = REPOSITORY.exec(named)?.groups?.name;
  return name === undefined ? { unreadable: true } : { name };
}

/**
 * @param {string[]} args `gh api` の後
 * @param {string | null} dir
 */
function apiPull(args, dir) {
  const name = args.map((arg) => API_PULLS.exec(arg)?.groups?.name).find(Boolean);
  if (name === undefined) return null;
  const method = optionOf(args, "X", "method");
  const creates =
    method === undefined
      ? args.some((arg) => API_BODY.test(arg))
      : method.toUpperCase() === "POST";
  if (!creates) return null;
  return targetOf(API_HERE.test(name) ? undefined : name, dir);
}

/**
 * @param {string[]} args `gh pr` の後
 * @param {string[]} prefix
 * @param {string | null} dir
 */
function prPull(args, prefix, dir) {
  if (!args.includes("create") && !args.includes("new")) return null;
  const verb = args.find((arg, i) => !arg.startsWith("-") && !/^(?:-[defiw]*R|--repo)$/u.test(args[i - 1] ?? ""));
  if (verb !== "create" && verb !== "new") return null;
  const inherited = prefix.find((word) => word.startsWith("GH_REPO="))?.slice("GH_REPO=".length);
  return targetOf(optionOf(args, "R", "repo") ?? inherited, dir);
}

const HOME = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/u;

/**
 * `cd` した先。変数や `cd -` は読めないので null
 * @param {string | null} dir
 * @param {string} to
 */
function moved(dir, to) {
  const path = to.replace(HOME, () => homedir());
  if (path === "-" || path.includes("$")) return null;
  return dir === null && !path.startsWith("/") ? null : resolve(dir ?? "/", path);
}

/**
 * @param {string[]} prefix
 * @param {string[]} words
 * @param {string | null} dir
 */
function ghPull(prefix, [program, group, ...args], dir) {
  if (program !== "gh") return null;
  if (group === "api") return apiPull(args, dir);
  return group === "pr" ? prPull(args, prefix, dir) : null;
}

/**
 * コマンドが終わった後の場所。`popd` の戻る先は追わない
 * @param {string[]} words
 * @param {string | null} dir
 */
function dirAfter([program, to], dir) {
  if (program === "cd" || program === "pushd") return moved(dir, to ?? "~");
  return program === "popd" ? null : dir;
}

/**
 * コマンドごとに、流れる場所を添える
 * @param {Reader["items"]} items
 * @param {string} cwd
 */
function* located(items, cwd) {
  /** @type {(string | null)[]} `( … )` の外の場所 */
  const outer = [];
  /** @type {string | null} */
  let dir = cwd;
  for (const item of items) {
    if (item === "(") outer.push(dir);
    else if (item === ")") dir = outer.pop() ?? null;
    else {
      const { prefix, rest } = splitPrefix(item);
      yield { prefix, rest, dir };
      dir = dirAfter(rest, dir);
    }
  }
}

/**
 * PR を作る最初の gh と、その作る先。作らないコマンドなら null
 * @param {string} command
 * @param {string} cwd
 * @param {string} passMark 頭に付いていれば数えない代入
 * @returns {Target | null}
 */
export function findPull(command, cwd, passMark) {
  const reader = new Reader(withoutHeredocs(command).replaceAll("\\\n", " "));
  // 組にならない `)`（case の腕）で止まらず、終わりまで読む
  while (!reader.done()) reader.list();
  for (const { prefix, rest, dir } of located(reader.items, cwd)) {
    const found = prefix.includes(passMark) ? null : ghPull(prefix, rest, dir);
    if (found !== null) return found;
  }
  return null;
}
