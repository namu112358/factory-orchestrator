/**
 * 名前の設定（Issue #121）。PR のブランチから Issue を引く形・係の Routine が PR を作るアカウント・
 * PR の向き先（元のブランチ）・CI のチェックの名前・マージの列のチェックの名前と、落ちたと読む題（Issue #270）。
 * core は環境変数を読まない。Worker が環境変数の文字列を parseNaming に渡し、できた Naming を core の関数に引数で渡す。
 * 既定（DEFAULT_NAMING）は、設定を足す前の値（`claude/issue-<番号>`・rules.ts の ROUTINE_PR_AUTHOR・`main`・`check`）。
 * 元のブランチの既定は、2026-12-17 に `probe/setup` から `main` に替えた（.mergify.yml の `base=` と合わせる。Epic #52）。
 */
import {
  CI_CHECK_NAMES,
  MERGE_QUEUE_CHECK,
  MERGE_QUEUE_FAILED_TITLES,
  ROUTINE_PR_AUTHOR,
} from "./rules.ts";

/** 名前の設定（parseNaming が作る） */
export type Naming = {
  /** ブランチの形（`{issue}` で終わり、任意で `{login}` を 1 つ含む）。先に書いたものから当てる。先頭が Routine に渡す形 */
  branches: readonly string[];
  /** 係の Routine が PR を作る GitHub のアカウントの login（Routine に渡すブランチには使わない。Issue #125） */
  prAuthor: string;
  /** PR の向き先（元のブランチ） */
  baseBranch: string;
  /** CI のチェックの名前。これらが失敗したときだけ、外の番から AI の番に戻す */
  ciChecks: readonly string[];
  /** マージの列のチェックの名前（Issue #270）。頭の commit にこのチェックが無ければ、列では何もしない */
  queueCheck: string;
  /** 列のチェックの題（`output.title`）がこれらのどれかで始まれば、「列のテストで落ちて外れた」と読む */
  queueFailedTitles: readonly string[];
};

/** 設定の環境変数（どれも秘密でない。空・無しなら既定） */
export type NamingVars = {
  ISSUE_BRANCH?: string;
  ROUTINE_PR_AUTHOR?: string;
  BASE_BRANCH?: string;
  CI_CHECK_NAMES?: string;
  MERGE_QUEUE_CHECK?: string;
  MERGE_QUEUE_FAILED_TITLES?: string;
};

/** 既定のブランチの形 */
export const DEFAULT_BRANCH = "claude/issue-{issue}";
/** 既定の元のブランチ */
export const DEFAULT_BASE_BRANCH = "main";

export const DEFAULT_NAMING: Naming = {
  branches: [DEFAULT_BRANCH],
  prAuthor: ROUTINE_PR_AUTHOR,
  baseBranch: DEFAULT_BASE_BRANCH,
  ciChecks: CI_CHECK_NAMES,
  queueCheck: MERGE_QUEUE_CHECK,
  queueFailedTitles: MERGE_QUEUE_FAILED_TITLES,
};

/** ブランチの名前から読んだもの。login は `{login}` の部分（形に無ければ null）・remake は作り直しの末尾 `-r<n>` の n（無ければ null） */
export type BranchMatch = { issue: number; login: string | null; remake: number | null };

/** GitHub の login に使える字（英数字とハイフン） */
const LOGIN = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?";
/**
 * 形の地の部分に使える字（ブランチの名前として素直なもの）。`.` は入れない（Routine に渡す名前は、docs/jobs/fix.md の確かめ
 * （ROUTINE_BRANCH）に通るものだけにする。Issue #125）
 */
const LITERAL = /^[A-Za-z0-9_/-]*$/;
/** GitHub の login（`[bot]` で終わる App のアカウントも読む） */
const LOGIN_VALUE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/;
/** ブランチの名前（git の決まりのうち、ここで使う素直なもの） */
const BRANCH_VALUE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
/**
 * Routine に渡すブランチの名前（`/claim` の答えの branch）に使える字。docs/jobs/fix.md の確かめ
 * （`^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$`）と同じ。手順書は、この名前を正規表現の頭に入れて PR を探すので、`.` を入れない
 */
export const ROUTINE_BRANCH = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;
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

/** 形が `{login}` を含むか */
const hasLogin = (pattern: string): boolean => pattern.includes("{login}");

/** 「,」で区切った値（前後の空白を除き、空は捨てる） */
const list = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

/**
 * 設定の環境変数を読む。値が空・無しなら既定。合わない値は使わず既定にし、problems に理由を残す（Worker が記録に出す）。
 * - ISSUE_BRANCH: ブランチの形（「,」で区切って複数。例 `{login}/issue-{issue}`）。合わない形は捨てる（全部捨てたら既定）。
 *   `{login}` を含まない形が 1 つも無ければ、既定の形（DEFAULT_BRANCH）を後ろに足す（回の持ち主が分からない Issue に渡す名前を、
 *   設定の形でその Issue に戻せるように。読むときも作るときも使う。Issue #125）
 * - ROUTINE_PR_AUTHOR: 係の Routine が PR を作るアカウントの login
 * - BASE_BRANCH: PR の向き先
 * - CI_CHECK_NAMES: CI のチェックの名前（「,」で区切って複数）
 * - MERGE_QUEUE_CHECK: マージの列のチェックの名前（Issue #270）
 * - MERGE_QUEUE_FAILED_TITLES: 列のチェックの題のうち、落ちたと読む頭（「,」で区切って複数）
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
  const queue = (vars.MERGE_QUEUE_CHECK ?? "").trim();
  const titles = list(vars.MERGE_QUEUE_FAILED_TITLES);
  return {
    naming: {
      branches:
        branches.length === 0
          ? DEFAULT_NAMING.branches
          : branches.some((p) => !hasLogin(p))
            ? branches
            : [...branches, DEFAULT_BRANCH],
      prAuthor: author !== "" && LOGIN_VALUE.test(author) ? author : DEFAULT_NAMING.prAuthor,
      baseBranch: base !== "" && BRANCH_VALUE.test(base) ? base : DEFAULT_NAMING.baseBranch,
      ciChecks: checks.length > 0 ? checks : DEFAULT_NAMING.ciChecks,
      queueCheck: queue !== "" ? queue : DEFAULT_NAMING.queueCheck,
      queueFailedTitles: titles.length > 0 ? titles : DEFAULT_NAMING.queueFailedTitles,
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
 * Routine に渡す新しいブランチの名前。設定の先頭の形に、Issue の番号と回の持ち主のログイン名（login）を入れる（Issue #125）。
 * PR を作るアカウント（prAuthor。bot のことがある）の名前は使わない。
 * 先頭の形に `{login}` があるのに、持ち主が分からない・ログイン名の形でない（`[bot]` 付きなど）ときは、`{login}` を含まない
 * 最初の形を使い、それも無ければ既定の形（DEFAULT_BRANCH）にする。できた名前が設定の形で Issue に戻らなければ、既定の形にする
 */
export function branchFor(
  issue: number,
  naming: Naming = DEFAULT_NAMING,
  login?: string | null,
): string {
  const who = typeof login === "string" && new RegExp(`^${LOGIN}$`).test(login) ? login : null;
  const pattern =
    who !== null
      ? (naming.branches[0] ?? DEFAULT_BRANCH)
      : (naming.branches.find((p) => !hasLogin(p)) ?? DEFAULT_BRANCH);
  const name = pattern.replace("{login}", who ?? "").replace("{issue}", String(issue));
  const fallback = DEFAULT_BRANCH.replace("{issue}", String(issue));
  return ROUTINE_BRANCH.test(name) && matchBranch(name, naming)?.issue === issue ? name : fallback;
}

/**
 * `/claim` の答えの branch（Issue #125）。その Issue の開いている PR があれば、その PR のブランチ（直し・起こし直しが、今ある PR を
 * 探せるように）。無ければ、回の持ち主のログイン名で作る新しいブランチの名前（branchFor）。
 * PR のブランチは、手順書の確かめに通る字（ROUTINE_BRANCH）だけで、設定の形でその Issue に戻るものだけを使う
 * （ほかの PR のブランチ（`.` を含むなど）なら、新しいブランチの名前を返す。手順書は、その名前の後が `-` か `/` の PR も探す）
 */
export function claimBranch(
  issue: number,
  naming: Naming = DEFAULT_NAMING,
  from: { pullRef?: string | null; login?: string | null } = {},
): string {
  const ref = from.pullRef;
  if (
    typeof ref === "string" &&
    ROUTINE_BRANCH.test(ref) &&
    matchBranch(ref, naming)?.issue === issue
  ) {
    return ref;
  }
  return branchFor(issue, naming, from.login);
}

/** CI のチェック（設定の名前）か */
export function isCiCheck(name: unknown, naming: Naming = DEFAULT_NAMING): boolean {
  return typeof name === "string" && naming.ciChecks.includes(name);
}

/** マージの列のチェック（設定の名前）か（Issue #270） */
export function isQueueCheck(name: unknown, naming: Naming = DEFAULT_NAMING): boolean {
  return typeof name === "string" && name === naming.queueCheck;
}

/** 列のチェックの題が、「列のテストで落ちて外れた」を示すか（設定の題のどれかで始まる。Issue #270） */
export function isQueueFailedTitle(title: unknown, naming: Naming = DEFAULT_NAMING): boolean {
  return (
    typeof title === "string" && naming.queueFailedTitles.some((t) => title.trim().startsWith(t))
  );
}
