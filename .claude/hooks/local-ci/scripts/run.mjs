#!/usr/bin/env node
// 宣言（local-ci.json）の検査を並べて流し、commit ごとに結果を残す。使い方: node run.mjs [検査の id …]（省くと全部）
// 記録は、CI の答えと後で比べるためのもので、改ざんできない証明ではない。検査の出力は、秘密の値が混ざりうるので残さない。

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { FILE, InputError, readDeclaration } from "./declaration.mjs";

/** 検査のコマンドに、土台の SHA を渡す環境変数 */
const BASE_ENV = "LOCAL_CI_BASE";
/** 検査のコマンドが、流した範囲を書くファイルを渡す環境変数。書かなくてもよい */
const SCOPE_ENV = "LOCAL_CI_SCOPE_FILE";

/** 終了コード */
const OK = 0;
const NOT_PASSED = 1;
const BAD_INPUT = 2;

/**
 * void の理由。道具の版が違う・作業ツリーが汚い・流す間に HEAD が動いた・土台が分からない
 * @typedef {"tool" | "dirty" | "head-moved" | "no-base"} Reason
 * @typedef {{ name: string, version: string | null, expected: string | null, ok: boolean }} ToolState version は、読めなければ null
 * tests は、流したテストの数（数え方は検査が決める）
 * @typedef {{ scope: "all" | "changed", tests: number }} Scope
 * void は、合格とも不合格とも数えない。exit は、シグナルで止まれば null
 * @typedef {{ id: string, verdict: "pass" | "fail" | "void", reasons: Reason[], exit: number | null, ms: number, tools: ToolState[], jobs: string[] } & Partial<Scope>} CheckResult
 * complete は、宣言した検査を全部流したか
 * @typedef {{ at: string, head: string, base: string | null, complete: boolean, ms: number, checks: CheckResult[] }} Run
 * @typedef {import("./declaration.mjs").Check} Check
 * @typedef {import("./declaration.mjs").Declaration} Declaration
 */

/**
 * git の答え。失敗したら null。git は PATH から探さない（依存が置いた同じ名前のコマンドを動かさない）
 * @param {string} dir
 * @param {string[]} args
 */
function git(dir, ...args) {
  // 並んで流れる検査の git と、索引の鍵を取り合わない
  const result = spawnSync("/usr/bin/git", ["--no-optional-locks", ...args], {
    cwd: dir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * 既定のブランチとの merge-base。クラウドの clone には origin/HEAD が無い
 * @param {string} root
 */
const baseOf = (root) =>
  git(root, "merge-base", "HEAD", "origin/HEAD") ?? git(root, "merge-base", "HEAD", "origin/main");

/** @param {string} root */
const treeOf = (root) => ({
  head: git(root, "rev-parse", "HEAD"),
  // 人の設定（status.showUntrackedFiles）で、新しいファイルを見落とさない。読めないときも、汚いとみなす
  dirty: git(root, "status", "--porcelain", "--untracked-files=normal") !== "",
});

/**
 * 流しているコマンドの、プロセスの組の番号
 * @type {Set<number>}
 */
const groups = new Set();

/** @param {number} group */
function killGroup(group) {
  try {
    process.kill(-group, "SIGKILL");
  } catch {
    // もう 1 つも残っていない
  }
}

/** 止められたら、流している検査も止める。記録は、最後まで流した回だけ残す */
function stopWithChildren() {
  for (const [signal, code] of /** @type {const} */ ([
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ]))
    process.once(signal, () => {
      for (const group of groups) killGroup(group);
      process.exit(code);
    });
}

/**
 * @param {string} command
 * @param {string} root
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ exit: number | null, out: string, output: string, ms: number }>} out は標準出力だけ、output は標準エラーも混ぜたもの
 */
function shell(command, root, env) {
  const from = performance.now();
  return new Promise((done) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      // 組を分けて、コマンドが起動したものまで、まとめて止められるようにする
      detached: true,
    });
    const { pid } = child;
    if (pid !== undefined) {
      groups.add(pid);
      child.on("exit", () => {
        groups.delete(pid);
        // 出力を握ったまま残ったものがあると、close が来ずに終わらない
        killGroup(pid);
      });
    }
    /** @type {Buffer[]} */
    const chunks = [];
    /** @type {Buffer[]} */
    const out = [];
    child.stdout.on("data", (chunk) => {
      out.push(chunk);
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    /** @param {number | null} exit */
    const end = (exit, note = "") =>
      done({
        exit,
        out: Buffer.concat(out).toString("utf8"),
        output: Buffer.concat(chunks).toString("utf8") + note,
        ms: Math.round(performance.now() - from),
      });
    child.on("error", (error) => end(null, error.message));
    child.on("close", (exit) => end(exit));
  });
}

/**
 * 書いた桁までを比べる（26 は 26.15.1 に合い、2 は 26 に合わない）
 * @param {string | null} actual
 * @param {string} expected
 */
const sameVersion = (actual, expected) => `${actual}.`.startsWith(`${expected}.`);

/**
 * @param {Declaration} declaration
 * @param {Check[]} checks
 * @param {string} root
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<Map<string, ToolState>>}
 */
async function toolStates({ tools }, checks, root, env) {
  const names = [...new Set(checks.flatMap((check) => check.tools))];
  const states = names.map(async (name) => {
    const { command, version: expected = null } = tools[name];
    const { exit, out } = await shell(command, root, env);
    const version = exit === 0 ? (/\d+(?:\.\d+)*/u.exec(out)?.[0] ?? null) : null;
    const ok = exit === 0 && (expected === null || sameVersion(version, expected));
    return /** @type {const} */ ([name, { name, version, expected, ok }]);
  });
  return new Map(await Promise.all(states));
}

/**
 * 同時に流す数を抑える。待たせたものは、頼まれた順に流す
 * @param {number} limit
 */
function slots(limit) {
  let free = limit;
  /** @type {(() => void)[]} */
  const waiting = [];
  /**
   * @template T
   * @param {() => Promise<T>} job
   */
  return async (job) => {
    if (free > 0) free -= 1;
    else await new Promise((go) => waiting.push(() => go(undefined)));
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  };
}

/**
 * コマンドが書いた範囲。書いていないか、形が違えば、何も残さない
 * @param {string} file
 * @returns {Scope | {}}
 */
function readScope(file) {
  try {
    const { scope, tests } = JSON.parse(readFileSync(file, "utf8"));
    const known = scope === "all" || scope === "changed";
    return known && Number.isSafeInteger(tests) && tests >= 0 ? { scope, tests } : {};
  } catch {
    return {};
  }
}

/**
 * 検査を 1 つ流し、流した範囲も読む
 * @param {string} command
 * @param {string} root
 * @param {NodeJS.ProcessEnv} env
 */
async function runCheck(command, root, env) {
  const dir = mkdtempSync(join(tmpdir(), "local-ci-"));
  const file = join(dir, "scope.json");
  try {
    const result = await shell(command, root, { ...env, [SCOPE_ENV]: file });
    return { ...result, scope: readScope(file) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @param {Check[]} checks
 * @param {string} root
 * @param {NodeJS.ProcessEnv} env
 */
function runChecks(checks, root, env) {
  // CPU が 1 つでも、長い検査の後ろに短い検査を並ばせない
  const slot = slots(Math.max(2, availableParallelism()));
  /** @type {Map<string, ReturnType<typeof runCheck>>} */
  const running = new Map();
  for (const { id, command, after } of checks) {
    // 一部だけを流すときは、流さない検査を待たない
    const earlier = Promise.all(after.flatMap((name) => running.get(name) ?? []));
    running.set(
      id,
      earlier.then(() => slot(() => runCheck(command, root, env))),
    );
  }
  return Promise.all(
    checks.map(async (check) => {
      const result = await /** @type {ReturnType<typeof runCheck>} */ (running.get(check.id));
      if (result.exit !== 0) process.stdout.write(`\n--- ${check.id} の出力\n${result.output}\n`);
      return { check, ...result };
    }),
  );
}

/**
 * 検査の答えを数えられない理由のうち、全部の検査に効くもの
 * @param {ReturnType<typeof treeOf>} before
 * @param {ReturnType<typeof treeOf>} after
 * @param {string | null} base
 * @returns {Reason[]}
 */
function treeReasons(before, after, base) {
  /** @type {[boolean, Reason][]} */
  const found = [
    [before.dirty || after.dirty, "dirty"],
    [before.head !== after.head, "head-moved"],
    [base === null, "no-base"],
  ];
  return found.filter(([hit]) => hit).map(([, reason]) => reason);
}

/**
 * @param {number | null} exit
 * @param {Reason[]} reasons
 */
function verdictOf(exit, reasons) {
  if (reasons.length > 0) return "void";
  return exit === 0 ? "pass" : "fail";
}

/**
 * @param {Declaration} declaration
 * @param {string[]} ids
 */
function choose({ checks }, ids) {
  const unknown = ids.filter((id) => !checks.some((check) => check.id === id));
  if (unknown.length > 0) throw new InputError(`${FILE} に無い検査: ${unknown.join(", ")}`);
  return ids.length === 0 ? checks : checks.filter(({ id }) => ids.includes(id));
}

/**
 * @param {string} root
 * @param {Declaration} declaration
 * @param {Check[]} checks
 * @returns {Promise<Run>}
 */
async function runAll(root, declaration, checks) {
  const from = performance.now();
  const before = treeOf(root);
  if (before.head === null) throw new InputError("commit が無いので、結果を残せない");
  const base = baseOf(root);
  // 土台が分からないときに、外から来た値を土台として渡さない
  const env = { ...process.env, [BASE_ENV]: base ?? "" };
  const states = await toolStates(declaration, checks, root, env);
  const results = await runChecks(checks, root, env);
  const shared = treeReasons(before, treeOf(root), base);
  return {
    at: new Date().toISOString(),
    head: before.head,
    base,
    complete: checks.length === declaration.checks.length,
    ms: Math.round(performance.now() - from),
    checks: results.map(({ check: { id, tools, jobs }, exit, ms, scope }) => {
      const used = tools.map((name) => /** @type {ToolState} */ (states.get(name)));
      /** @type {Reason[]} */
      const reasons = used.every(({ ok }) => ok) ? shared : ["tool", ...shared];
      return { id, verdict: verdictOf(exit, reasons), reasons, exit, ms, tools: used, jobs, ...scope };
    }),
  };
}

/**
 * 1 回を 1 行で足す。上書きすると、流し直すたびに答えの変わる検査が見えなくなる
 * @param {string} root
 * @param {Run} run
 */
function save(root, run) {
  const common = /** @type {string} */ (git(root, "rev-parse", "--git-common-dir"));
  // commit に入らず、worktree をまたいで同じ場所にする
  const dir = join(realpathSync(resolve(root, common)), "local-ci");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${run.head}.jsonl`);
  appendFileSync(file, `${JSON.stringify(run)}\n`);
  return file;
}

/** @type {Record<Reason, string>} */
const REASON_TEXT = {
  tool: "道具の版が違う",
  dirty: "commit していない変更がある",
  "head-moved": "流す間に HEAD が動いた",
  "no-base": "土台が分からない（git fetch origin で、既定のブランチを取る）",
};

/** @param {ToolState} tool */
function toolText({ name, version, expected }) {
  const wanted = expected === null ? "" : `（宣言は ${expected}）`;
  return `${name} が ${version ?? "確かめられない"}${wanted}`;
}

/** @param {CheckResult} result */
function line({ id, verdict, reasons, exit, ms, tools, scope, tests }) {
  const wrong = tools.filter(({ ok }) => !ok).map(toolText);
  const why = [...reasons.map((reason) => REASON_TEXT[reason]), ...wrong].join("・");
  const range = scope === undefined ? "" : `・${scope === "all" ? "全部" : "変更した範囲"}の ${tests} 件`;
  const end = `終了コード ${exit ?? "なし"}・${(ms / 1000).toFixed(1)} 秒${range}`;
  return `${verdict.padEnd(4)}  ${id}（${end}） ${why}`.trimEnd();
}

/** @param {string[]} ids */
async function main(ids) {
  const root = git(process.cwd(), "rev-parse", "--show-toplevel");
  if (root === null) throw new InputError("git のリポジトリの中で流す");
  const declaration = readDeclaration(root);
  if (declaration === null) {
    process.stdout.write(`宣言（${FILE}）が無いので、何も流さない\n`);
    return OK;
  }
  stopWithChildren();
  const run = await runAll(root, declaration, choose(declaration, ids));
  const file = save(root, run);
  process.stdout.write(`\n${run.checks.map(line).join("\n")}\n記録: ${file}\n`);
  return run.checks.every(({ verdict }) => verdict === "pass") ? OK : NOT_PASSED;
}

if (realpathSync(process.argv[1] ?? "") === import.meta.filename) {
  process.exitCode = await main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof InputError ? error.message : error?.stack}\n`);
    return BAD_INPUT;
  });
}
