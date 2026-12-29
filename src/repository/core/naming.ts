/**
 * 名前の設定（docs/design/naming.md）。
 * core は環境変数を読まない。Worker が環境変数の文字列を parseNaming に渡し、できた Naming を core の関数に引数で渡す。
 * 元のブランチの既定は、.mergify.yml の `base=` と合わせる。
 */
import * as v from "valibot";

import {
  BODY_CHECKS,
  CI_CHECK_NAMES,
  GATE_CHECKS,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
  ROUTINE_PR_AUTHOR,
} from "../../flow/core/rules.ts";
import { envValue } from "../../flow/core/schema.ts";
import { type MergeQueue, mergeQueueOf, MERGIFY } from "./merge-queue.ts";

/** レビューの合否のチェックの名前と、それを付ける App。レビューを書くのは、その App の bot（`<slug>[bot]`）とみなす */
type ReviewCheck = { name: string; appSlug: string };

export type Naming = {
  /** ブランチの形（`{issue}` で終わり、任意で `{login}` を 1 つ含む）。先に書いたものから当てる。先頭が Routine に渡す形 */
  branches: readonly string[];
  /** Routine が PR を作るアカウント（Routine に渡すブランチには使わない） */
  prAuthor: string;
  /** PR の向き先 */
  baseBranch: string;
  /** これらが失敗したときだけ、外の番から AI の番に戻す */
  ciChecks: readonly string[];
  /** GATE_CHECKS のうち、このリポジトリでは合否にも直しにも数えないもの */
  ignoredChecks: readonly string[];
  /** レビューの合否のチェック。null はレビュー役を使わない（CI だけで合格とし、合否を待たない） */
  reviewCheck: ReviewCheck | null;
  /** null はマージの列を使わない */
  mergeQueue: MergeQueue | null;
};

/** どれも秘密でない。空・無しなら既定 */
export type NamingVars = {
  ISSUE_BRANCH?: string | undefined;
  ROUTINE_PR_AUTHOR?: string | undefined;
  BASE_BRANCH?: string | undefined;
  CI_CHECK_NAMES?: string | undefined;
  IGNORED_CHECKS?: string | undefined;
  REVIEW_CHECK?: string | undefined;
  MERGE_QUEUE_CHECK?: string | undefined;
  MERGE_QUEUE_FAILED_TITLES?: string | undefined;
};

/** 管理画面が、推奨するツールの動きを読むのに使う設定。本体の Worker が、環境の値を毎時の様子に入れる */
export const TOOL_SETTINGS = [
  "CI_CHECK_NAMES",
  "REVIEW_CHECK",
  "MERGE_QUEUE_CHECK",
] as const satisfies readonly (keyof NamingVars)[];

const DEFAULT_BRANCH = "claude/issue-{issue}";
const DEFAULT_BASE_BRANCH = "main";

export const DEFAULT_NAMING: Naming = {
  branches: [DEFAULT_BRANCH],
  prAuthor: ROUTINE_PR_AUTHOR,
  baseBranch: DEFAULT_BASE_BRANCH,
  ciChecks: CI_CHECK_NAMES,
  ignoredChecks: [],
  reviewCheck: { name: PULLFROG_CHECK_NAME, appSlug: PULLFROG_APP_SLUG },
  mergeQueue: MERGIFY,
};

/** remake は作り直しの末尾 `-r<n>` の n */
type BranchMatch = { issue: number; login: string | null; remake: number | null };

const LOGIN = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?";
/**
 * 形の地の部分に使える字。`.` は入れない（Routine に渡す名前は、docs/jobs/fix.md の確かめ（ROUTINE_BRANCH）に通るものだけにする）
 */
const LITERAL = /^[A-Za-z0-9_/-]*$/u;
/** `[bot]` で終わる App のアカウントも読む */
const LOGIN_VALUE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/u;
/** git の決まりのうち、ここで使う素直なもの */
const BRANCH_VALUE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;
/**
 * Routine に渡すブランチの名前（`/claim` の答えの branch）に使える字。docs/jobs/fix.md の確かめ
 * （`^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$`）と同じ。手順書は、この名前を正規表現の頭に入れて PR を探すので、`.` を入れない
 */
const ROUTINE_BRANCH = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/u;
const loginValue = v.pipe(v.string(), v.regex(LOGIN_VALUE));
const branchValue = v.pipe(v.string(), v.regex(BRANCH_VALUE));
const checkValue = v.pipe(v.string(), v.regex(/^[^,]+$/u));
/** `<App の slug>/<チェックの名前>` か `none`。チェックの名前は `/` を含んでよい */
const NO_REVIEW = "none";
const REVIEW_VALUE = /^(?:none|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/\S(?:.*\S)?)$/u;
const reviewValue = v.pipe(v.string(), v.regex(REVIEW_VALUE));
/** `{issue}`・`{login}` の穴の確かめは holesFit に残す（穴の数と並びは、正規表現の 1 つの形にならない） */
const branchPattern = v.pipe(
  v.string(),
  v.check((p) => compile(p) !== null),
);

const escape = (s: string): string => s.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

/** `{login}{issue}` を断るのは、ログイン名の終わりの数字と番号の境が決まらないため */
function holesFit(pattern: string, parts: readonly string[]): boolean {
  const holes = parts.filter((p) => p.startsWith("{"));
  if (holes.filter((h) => h === "{issue}").length !== 1) return false;
  if (holes.filter((h) => h === "{login}").length > 1) return false;
  if (holes.some((h) => h !== "{issue}" && h !== "{login}")) return false;
  return !pattern.includes("{login}{issue}");
}

/**
 * 合わない形なら null。`{issue}` の後は、終わりか `-` か `/`（Issue 1 の形が `…issue-12` に当たらない）。
 * 作り直しの末尾 `-r<n>` を読む。
 */
function compile(pattern: string): RegExp | null {
  if (!pattern.endsWith("{issue}")) return null;
  const parts = pattern.split(/(\{[a-z]+\})/u);
  if (!holesFit(pattern, parts)) return null;
  let source = "^";
  for (const part of parts) {
    if (part === "{issue}") source += "(?<issue>[0-9]+)";
    else if (part === "{login}") source += `(?<login>${LOGIN})`;
    else if (LITERAL.test(part)) source += escape(part);
    else return null;
  }
  return new RegExp(`${source}(?:-r(?<remake>[1-9][0-9]*)(?=[-/]|$))?(?:[-/]|$)`, "u");
}

const hasLogin = (pattern: string): boolean => pattern.includes("{login}");

const list = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

/** 書き損じでレビューを飛ばさないよう、合わない値は「使わない」でなく既定にする */
function reviewCheckOf(raw: string | undefined, problems: string[]): ReviewCheck | null {
  const value = envValue(reviewValue, raw);
  if (value === null) problems.push("REVIEW_CHECK が合いません");
  if (typeof value !== "string") return DEFAULT_NAMING.reviewCheck;
  if (value === NO_REVIEW) return null;
  const slash = value.indexOf("/");
  return { appSlug: value.slice(0, slash), name: value.slice(slash + 1) };
}

/** 黙って検査を減らさないよう、GATE_CHECKS に無い名前（書き損じ）は使わずに知らせる */
function ignoredChecksOf(raw: string | undefined, problems: string[]): string[] {
  const names = list(raw);
  const gates = names.filter((name) => GATE_CHECKS.some((g) => g.name === name));
  if (gates.length < names.length)
    problems.push("IGNORED_CHECKS に、App のチェックでない名前があります");
  return gates;
}

function branchesOf(valid: string[]): Naming["branches"] {
  if (valid.length === 0) return DEFAULT_NAMING.branches;
  return valid.some((p) => !hasLogin(p)) ? valid : [...valid, DEFAULT_BRANCH];
}

/**
 * 合わない値は使わず既定にし、problems に理由を残す（Worker が記録に出す）。
 * ISSUE_BRANCH に `{login}` を含まない形が 1 つも無ければ、既定の形（DEFAULT_BRANCH）を後ろに足す（回の持ち主が分からない
 * Issue に渡す名前を、設定の形でその Issue に戻せるように。読むときも作るときも使う）
 */
export function parseNaming(vars: NamingVars): { naming: Naming; problems: string[] } {
  const problems: string[] = [];
  const patterns = list(vars.ISSUE_BRANCH);
  const branches = patterns.filter((p) => {
    const ok = v.is(branchPattern, p);
    if (!ok) problems.push(`ISSUE_BRANCH の形が合いません: ${p}`);
    return ok;
  });
  const author = envValue(loginValue, vars.ROUTINE_PR_AUTHOR);
  if (author === null) problems.push("ROUTINE_PR_AUTHOR が合いません");
  const base = envValue(branchValue, vars.BASE_BRANCH);
  if (base === null) problems.push("BASE_BRANCH が合いません");
  const checks = list(vars.CI_CHECK_NAMES).filter((c) => v.is(checkValue, c));
  const ignoredChecks = ignoredChecksOf(vars.IGNORED_CHECKS, problems);
  const reviewCheck = reviewCheckOf(vars.REVIEW_CHECK, problems);
  return {
    naming: {
      branches: branchesOf(branches),
      prAuthor: author ?? DEFAULT_NAMING.prAuthor,
      baseBranch: base ?? DEFAULT_NAMING.baseBranch,
      ciChecks: checks.length > 0 ? checks : DEFAULT_NAMING.ciChecks,
      ignoredChecks,
      reviewCheck,
      mergeQueue: mergeQueueOf(vars.MERGE_QUEUE_CHECK, list(vars.MERGE_QUEUE_FAILED_TITLES)),
    },
    problems,
  };
}

const compiled = new Map<string, RegExp | null>();
function regexOf(pattern: string): RegExp | null {
  if (!compiled.has(pattern)) compiled.set(pattern, compile(pattern));
  return compiled.get(pattern) ?? null;
}

/** 手順書の確かめに通る名前（シェルに渡しても、文字のまま読まれる）か */
export const safeBranch = (ref: string | null): ref is string =>
  ref !== null && ROUTINE_BRANCH.test(ref);

/** 番号が Issue の番号にならない（0・安全な整数を超える）なら null */
function readMatch(m: RegExpExecArray): BranchMatch | null {
  const issue = Number(m.groups?.["issue"]);
  if (!Number.isSafeInteger(issue) || issue <= 0) return null;
  const remake = m.groups?.["remake"];
  return {
    issue,
    login: m.groups?.["login"] ?? null,
    remake: remake === undefined ? null : Number(remake),
  };
}

export function matchBranch(ref: unknown, naming: Naming = DEFAULT_NAMING): BranchMatch | null {
  if (typeof ref !== "string") return null;
  for (const pattern of naming.branches) {
    const m = regexOf(pattern)?.exec(ref);
    const match = m ? readMatch(m) : null;
    if (match !== null) return match;
  }
  return null;
}

/**
 * Routine に渡す新しいブランチの名前。PR を作るアカウント（prAuthor。bot のことがある）の名前は使わない。
 * 先頭の形に `{login}` があるのに、持ち主が分からない・ログイン名の形でない（`[bot]` 付きなど）ときは、`{login}` を含まない
 * 最初の形を使い、それも無ければ既定の形（DEFAULT_BRANCH）にする。できた名前が設定の形で Issue に戻らなければ、既定の形にする
 */
export function branchFor(
  issue: number,
  naming: Naming = DEFAULT_NAMING,
  login?: string | null,
): string {
  const who = typeof login === "string" && new RegExp(`^${LOGIN}$`, "u").test(login) ? login : null;
  const pattern =
    who !== null
      ? (naming.branches[0] ?? DEFAULT_BRANCH)
      : (naming.branches.find((p) => !hasLogin(p)) ?? DEFAULT_BRANCH);
  const name = pattern.replace("{login}", who ?? "").replace("{issue}", String(issue));
  const fallback = DEFAULT_BRANCH.replace("{issue}", String(issue));
  return ROUTINE_BRANCH.test(name) && matchBranch(name, naming)?.issue === issue ? name : fallback;
}

/**
 * `/claim` の答えの branch。その Issue の開いている PR があれば、その PR のブランチ（直し・起こし直しが、今ある PR を
 * 探せるように）。無ければ、新しいブランチの名前（branchFor）。
 * PR のブランチは、手順書の確かめに通る字（ROUTINE_BRANCH）だけで、設定の形でその Issue に戻るものだけを使う
 * （ほかの PR のブランチ（`.` を含むなど）なら、新しいブランチの名前を返す。手順書は、その名前の後が `-` か `/` の PR も探す）
 */
export function claimBranch(
  issue: number,
  naming: Naming = DEFAULT_NAMING,
  from: { pullRef?: string | null | undefined; login?: string | null | undefined } = {},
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

export function isCiCheck(name: unknown, naming: Naming = DEFAULT_NAMING): boolean {
  return typeof name === "string" && naming.ciChecks.includes(name);
}

export const isBodyCheck = (name: string | null): boolean =>
  name !== null && BODY_CHECKS.includes(name);

/** このリポジトリで成功を求める App のチェック */
export const gatesOf = (naming: Naming): typeof GATE_CHECKS =>
  GATE_CHECKS.filter((g) => !naming.ignoredChecks.includes(g.name));

/** CI のほかに成功を求める App のチェック（gatesOf）。同じ名前でも、ほかの App が付けたものは数えない */
export function isGateCheck(
  name: unknown,
  appSlug: unknown,
  naming: Naming = DEFAULT_NAMING,
): boolean {
  return gatesOf(naming).some((g) => g.name === name && g.appSlug === appSlug);
}

/** チェックの結論。失敗を別の結論で返す App（GATE_CHECKS の failsWith）は、failure にそろえる */
export function conclusionOf(
  run: {
    name: string | null;
    app: { slug: string | null };
    conclusion: string | null;
  } | null,
): string | null {
  if (run === null) return null;
  const gate = GATE_CHECKS.find((g) => g.name === run.name && g.appSlug === run.app.slug);
  return gate?.failsWith !== undefined && gate.failsWith === run.conclusion
    ? "failure"
    : run.conclusion;
}

/** 同じ名前でも、設定の App が付けたものでなければ数えない */
export function isReviewCheck(
  name: unknown,
  appSlug: unknown,
  naming: Naming = DEFAULT_NAMING,
): boolean {
  const review = naming.reviewCheck;
  return review !== null && name === review.name && appSlug === review.appSlug;
}

/** レビュー役の bot か。login は大文字と小文字を区別しない */
export function isReviewBot(login: string | null, naming: Naming = DEFAULT_NAMING): boolean {
  const review = naming.reviewCheck;
  return review !== null && login?.toLowerCase() === botOf(review);
}

const botOf = (review: ReviewCheck): string => `${review.appSlug}[bot]`;

/** 手順書（docs/jobs/）が `/claim` の答えの `tools` で読む、ツールの名前。null はその役を使わない */
type ClaimTools = {
  ci: readonly string[];
  ignored: readonly string[];
  review: { check: string; bot: string } | null;
  queue: { check: string; failed_titles: readonly string[] } | null;
};

export function claimTools({
  ciChecks,
  ignoredChecks,
  reviewCheck,
  mergeQueue,
}: Naming): ClaimTools {
  return {
    ci: ciChecks,
    ignored: ignoredChecks,
    review: reviewCheck && { check: reviewCheck.name, bot: botOf(reviewCheck) },
    queue: mergeQueue && { check: mergeQueue.check, failed_titles: mergeQueue.failedTitles },
  };
}
