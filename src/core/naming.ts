/**
 * 名前の設定（Issue #121）。PR のブランチから Issue を引く形・係の Routine が PR を作るアカウント・
 * PR の向き先（元のブランチ）・CI のチェックの名前。
 * core は環境変数を読まない。Worker が環境変数の文字列を parseNaming に渡し、できた Naming を core の関数に引数で渡す。
 * 既定（DEFAULT_NAMING）は、設定を足す前の値（`claude/issue-<番号>`・rules.ts の ROUTINE_PR_AUTHOR・`probe/setup`・`check`）。
 */
import { CI_CHECK_NAMES, ROUTINE_PR_AUTHOR } from "./rules.ts";

/** 名前の設定（parseNaming が作る） */
export type Naming = {
  /** ブランチの形（`{issue}` で終わり、任意で `{login}` を 1 つ含む）。先に書いたものから当てる。先頭が Routine に渡す形 */
  branches: readonly string[];
  /** 係の Routine が PR を作る GitHub のアカウントの login（`{login}` の形で Routine に渡すブランチにも使う） */
  prAuthor: string;
  /** PR の向き先（元のブランチ） */
  baseBranch: string;
  /** CI のチェックの名前。これらが失敗したときだけ、外の番から AI の番に戻す */
  ciChecks: readonly string[];
};

/** 設定の環境変数（どれも秘密でない。空・無しなら既定） */
export type NamingVars = {
  ISSUE_BRANCH?: string;
  ROUTINE_PR_AUTHOR?: string;
  BASE_BRANCH?: string;
  CI_CHECK_NAMES?: string;
};

/** 既定のブランチの形 */
export const DEFAULT_BRANCH = "claude/issue-{issue}";
/** 既定の元のブランチ */
export const DEFAULT_BASE_BRANCH = "probe/setup";

export const DEFAULT_NAMING: Naming = {
  branches: [DEFAULT_BRANCH],
  prAuthor: ROUTINE_PR_AUTHOR,
  baseBranch: DEFAULT_BASE_BRANCH,
  ciChecks: CI_CHECK_NAMES,
};

/** ブランチの名前から読んだもの。login は `{login}` の部分（形に無ければ null）・remake は作り直しの末尾 `-r<n>` の n（無ければ null） */
export type BranchMatch = { issue: number; login: string | null; remake: number | null };

/** GitHub の login に使える字（英数字とハイフン） */
const LOGIN = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?";
/** 形の地の部分に使える字（ブランチの名前として素直なもの） */
const LITERAL = /^[A-Za-z0-9._/-]*$/;
/** GitHub の login（`[bot]` で終わる App のアカウントも読む） */
const LOGIN_VALUE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/;
/** ブランチの名前（git の決まりのうち、ここで使う素直なもの） */
const BRANCH_VALUE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
/** チェックの名前（空でなく、「,」を含まない） */
const CHECK_VALUE = /^[^,]+$/;

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * ブランチの形を正規表現に直す。合わない形（`{issue}` で終わらない・`{issue}` か `{login}` が 2 つ以上・知らない `{…}`・
 * 地の部分に使えない字・`{login}` の直後が `{issue}`）なら null。
 * `{issue}` の後は、終わりか `-` か `/`（Issue 1 の形が `…issue-12` に当たらない）。作り直しの末尾 `-r<n>` を読む。
 */
function compile(pattern: string): RegExp | null {
  if (!pattern.endsWith("{issue}")) return null;
  const parts = pattern.split(/(\{[a-z]+\})/);
  const holes = parts.filter((p) => p.startsWith("{"));
  if (holes.filter((h) => h === "{issue}").length !== 1) return null;
  if (holes.filter((h) => h === "{login}").length > 1) return null;
  if (holes.some((h) => h !== "{issue}" && h !== "{login}")) return null;
  if (pattern.includes("{login}{issue}")) return null;
  let source = "^";
  for (const part of parts) {
    if (part === "{issue}") source += "(?<issue>[0-9]+)";
    else if (part === "{login}") source += `(?<login>${LOGIN})`;
    else if (LITERAL.test(part)) source += escape(part);
    else return null;
  }
  return new RegExp(`${source}(?:-r(?<remake>[1-9][0-9]*)(?=[-/]|$))?(?:[-/]|$)`);
}

/** 「,」で区切った値（前後の空白を除き、空は捨てる） */
const list = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

/**
 * 設定の環境変数を読む。値が空・無しなら既定。合わない値は使わず既定にし、problems に理由を残す（Worker が記録に出す）。
 * - ISSUE_BRANCH: ブランチの形（「,」で区切って複数。例 `{login}/issue-{issue}`）。合わない形は捨てる（全部捨てたら既定）
 * - ROUTINE_PR_AUTHOR: 係の Routine が PR を作るアカウントの login
 * - BASE_BRANCH: PR の向き先
 * - CI_CHECK_NAMES: CI のチェックの名前（「,」で区切って複数）
 */
export function parseNaming(vars: NamingVars): { naming: Naming; problems: string[] } {
  const problems: string[] = [];
  const patterns = list(vars.ISSUE_BRANCH);
  const branches = patterns.filter((p) => {
    const ok = compile(p) !== null;
    if (!ok) problems.push(`ISSUE_BRANCH の形が合いません: ${p}`);
    return ok;
  });
  const author = (vars.ROUTINE_PR_AUTHOR ?? "").trim();
  if (author !== "" && !LOGIN_VALUE.test(author)) problems.push("ROUTINE_PR_AUTHOR が合いません");
  const base = (vars.BASE_BRANCH ?? "").trim();
  if (base !== "" && !BRANCH_VALUE.test(base)) problems.push("BASE_BRANCH が合いません");
  const checks = list(vars.CI_CHECK_NAMES).filter((c) => CHECK_VALUE.test(c));
  return {
    naming: {
      branches: branches.length > 0 ? branches : DEFAULT_NAMING.branches,
      prAuthor: author !== "" && LOGIN_VALUE.test(author) ? author : DEFAULT_NAMING.prAuthor,
      baseBranch: base !== "" && BRANCH_VALUE.test(base) ? base : DEFAULT_NAMING.baseBranch,
      ciChecks: checks.length > 0 ? checks : DEFAULT_NAMING.ciChecks,
    },
    problems,
  };
}

const compiled = new Map<string, RegExp | null>();
function regexOf(pattern: string): RegExp | null {
  if (!compiled.has(pattern)) compiled.set(pattern, compile(pattern));
  return compiled.get(pattern) ?? null;
}

/** PR のブランチの名前を、設定の形で読む（先に書いた形から当てる）。どの形にも合わなければ null */
export function matchBranch(ref: unknown, naming: Naming = DEFAULT_NAMING): BranchMatch | null {
  if (typeof ref !== "string") return null;
  for (const pattern of naming.branches) {
    const m = regexOf(pattern)?.exec(ref);
    if (!m) continue;
    const issue = Number(m.groups?.["issue"]);
    if (!Number.isSafeInteger(issue) || issue <= 0) continue;
    const remake = m.groups?.["remake"];
    return {
      issue,
      login: m.groups?.["login"] ?? null,
      remake: remake === undefined ? null : Number(remake),
    };
  }
  return null;
}

/**
 * Routine に渡すブランチの名前（`/claim` の答えの branch）。設定の先頭の形に、Issue の番号と login を入れる。
 * login は、回を取った人が分かるまで（#120 の A2）は、係の Routine が PR を作るアカウント（prAuthor）
 */
export function branchFor(issue: number, naming: Naming = DEFAULT_NAMING, login?: string): string {
  const pattern = naming.branches[0] ?? DEFAULT_BRANCH;
  return pattern.replace("{login}", login ?? naming.prAuthor).replace("{issue}", String(issue));
}

/** CI のチェック（設定の名前）か */
export function isCiCheck(name: unknown, naming: Naming = DEFAULT_NAMING): boolean {
  return typeof name === "string" && naming.ciChecks.includes(name);
}
