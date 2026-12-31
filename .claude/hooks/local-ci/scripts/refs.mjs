// 1 つのコマンドの中で HEAD とブランチがどう動くかを、フックの時点の ref から順にたどり、push が送る commit を決める。

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { FILE } from "./declaration.mjs";

/** @typedef {import("./push.mjs").Step} Step */
/** @typedef {{ root: string, common: string }} Tree common は、worktree が分け合う git の置き場 */
/** @typedef {{ to: string, from: string }} Move from を指すブランチ to に移る。DETACHED なら、ブランチから外れる */

/** 同じコマンドの中で作る commit。フックの時点では SHA が無い */
export const NEW = "new";
const DETACHED = "";
const CREATES = /^(?:-[cCbB]|--create|--force-create|--orphan)$/u;

/**
 * @param {string} dir
 * @param {string[]} args
 */
export function git(dir, ...args) {
  const result = spawnSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * 作業ツリー。どの下の場所からでも同じ答えになる
 * @param {string | null} dir
 * @returns {Tree | null}
 */
export function treeOf(dir) {
  if (dir === null || !existsSync(dir)) return null;
  const root = git(dir, "rev-parse", "--show-toplevel");
  if (root === null) return null;
  return { root, common: resolve(root, git(root, "rev-parse", "--git-common-dir") ?? ".git") };
}

/**
 * もう origin にある commit か
 * @param {string} root
 * @param {string} sha
 */
export const isPushed = (root, sha) =>
  git(root, "rev-list", "-n1", sha, "--not", "--remotes=origin") === "";

/** `-` は、前のブランチを指す名前 @param {string} arg */
const isOption = (arg) => arg.startsWith("-") && arg !== "-";

/**
 * `git switch`・`git checkout` の移る先。ファイルを戻すだけなら null
 * @param {string[]} args
 * @returns {Move | null}
 */
function moveOf(args) {
  if (args.includes("--")) return null;
  const at = args.findIndex((arg) => CREATES.test(arg));
  const created = at === -1 ? undefined : args[at + 1];
  const names = args.filter((arg, index) => !isOption(arg) && (at === -1 || index !== at + 1));
  const [from = "HEAD", ...paths] = names;
  if (created !== undefined) return { to: created, from };
  if (from === "-") return { to: from, from: "@{-1}" };
  return names.length === 0 || paths.length > 0 ? null : { to: targetOf(from, args), from };
}

/**
 * @param {string} name
 * @param {string[]} args
 */
function targetOf(name, args) {
  if (args.some((arg) => /^(?:-d|--detach)$/u.test(arg))) return DETACHED;
  const isTracked = args.some((arg) => /^(?:-t|--track)$/u.test(arg));
  return isTracked ? name.slice(name.indexOf("/") + 1) : name;
}

/**
 * 送る commit に宣言があるか。作業ツリーの宣言で決めると、宣言を足す前の commit を送るときに、流せない検査を求める
 * @param {Tree} tree
 * @param {string} sha
 */
const isDeclared = ({ root }, sha) =>
  sha === NEW
    ? existsSync(join(root, FILE))
    : git(root, "cat-file", "-e", `${sha}:${FILE}`) !== null;

export class Refs {
  /**
   * 同じコマンドの中で動いた ref の先。null は、分からない
   * @type {Map<string, string | null>}
   */
  #moved = new Map();
  /**
   * 作業ツリーごとの、今のブランチ
   * @type {Map<string, string>}
   */
  #heads = new Map();
  /** 同じコマンドの中で commit を作ったリポジトリ */
  #committed = new Set();

  /** @param {Tree} tree */
  #head({ root }) {
    return this.#heads.get(root) ?? git(root, "symbolic-ref", "--short", "-q", "HEAD") ?? DETACHED;
  }

  /**
   * ブランチは worktree で分け合い、外れた HEAD は作業ツリーごとに持つ
   * @param {Tree} tree
   * @param {string} name
   */
  #key({ root, common }, name) {
    return name === DETACHED ? root : `${common}\n${name}`;
  }

  /**
   * @param {Tree} tree
   * @param {string} source
   * @returns {string | null}
   */
  #commitOf(tree, source) {
    const name = source.replace(/^refs\/heads\//u, "");
    const isHead = name === "HEAD" || name === "@";
    const known = this.#moved.get(this.#key(tree, isHead ? this.#head(tree) : name));
    if (known !== undefined) return known;
    const ref = isHead ? this.#head(tree) || "HEAD" : source;
    // `HEAD~1` などは、HEAD が動いた後では引けない
    if (/^(?:HEAD|@)./u.test(ref) && this.#heads.has(tree.root)) return null;
    return git(tree.root, "rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`);
  }

  /**
   * @param {Tree} tree
   * @param {string[]} args `git reset` の後
   */
  #reset(tree, args) {
    if (args.includes("--")) return;
    const target = this.#commitOf(tree, args.find((arg) => !arg.startsWith("-")) ?? "HEAD");
    if (target !== null) this.#set(tree, this.#head(tree), target);
  }

  /**
   * @param {Tree} tree
   * @param {string} verb
   * @param {string[]} args
   */
  #switch(tree, verb, args) {
    const move = moveOf(args);
    if (move === null) return;
    const { to, from } = move;
    const commit = this.#commitOf(tree, from) ?? this.#commitOf(tree, `origin/${from}`);
    // `git checkout <ファイル>` は、HEAD を動かさない
    const isFile = verb === "checkout" && commit === null;
    if (isFile && to === from) return;
    this.#set(tree, to, commit);
  }

  /**
   * @param {Tree} tree
   * @param {string} name
   * @param {string | null} commit
   */
  #set(tree, name, commit) {
    this.#heads.set(tree.root, name);
    this.#moved.set(this.#key(tree, name), commit);
  }

  /**
   * 1 つ進め、push なら、送る commit を返す（NEW は、まだ無い commit）。宣言が無い・読めないなら null
   * @param {Step} step
   * @returns {(Tree & { sha: string }) | null}
   */
  advance(step) {
    const tree = treeOf(step.dir);
    if (tree === null) return null;
    if (step.kind === "push") return this.#sent(tree, step.source);
    if (step.kind === "commit") {
      this.#set(tree, this.#head(tree), NEW);
      this.#committed.add(tree.common);
    } else if (step.verb === "reset") this.#reset(tree, step.args);
    else this.#switch(tree, step.verb, step.args);
    return null;
  }

  /**
   * @param {Tree} tree
   * @param {string | null} source
   */
  #sent(tree, source) {
    // 引けない名前は、先に commit を作っていれば、その commit を送ると読む
    const unknown = this.#committed.has(tree.common) ? NEW : null;
    const sha = (source === null ? null : this.#commitOf(tree, source)) ?? unknown;
    return sha !== null && isDeclared(tree, sha) ? { ...tree, sha } : null;
  }
}
