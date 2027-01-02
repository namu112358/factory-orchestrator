/**
 * 分けた PR がマージされた後、同じ Issue の残りを、人に聞かずに次の実装へ進めてよいか（Issue #2174 の案 A）。
 * 分からないものは、どれも待つ側に倒す
 */
import { ownedPaths } from "../../dispatch/core/codeowners.ts";
import { type Protection, protectedFiles } from "../../dispatch/core/protected-paths.ts";
import type { AutoLine } from "../../flow/core/flow.ts";
import { humanHeld, labelFlags } from "../../flow/core/labels.ts";
import { limitOf } from "../../flow/core/limits.ts";
import { inCriteria, reduced, type Remaining, sameScope } from "../../flow/core/remaining.ts";
import { heavier, inAutoScope } from "../../flow/core/triage.ts";
import type { AuthorTrust } from "../../github/core/observe.ts";
import { readMarkdown } from "../../slack/core/fences.ts";

/** 人が合図を付けてから、自動で続ける回数の上限（PR は合わせて 3 本） */
export const MAX_CONTINUES = limitOf("max-continues");

/** 自動で始めてよい上限を広げても、続きは人に聞く */
const ALWAYS_ASK = "risk:critical";

/** 整えの回が人に回す仕組みのファイル（docs/jobs/refine.md の一覧と同じ。test/core/continue.test.ts が確かめる） */
export const MECHANISM_PATHS: readonly string[] = [
  ".claude",
  ".github/workflows",
  "AGENTS.md",
  "CLAUDE.md",
  ".mergify.yml",
  "docs/jobs",
  "docs/routine/prompt.md",
  "docs/routine/entry.md",
];

/** 本文が null なら、読めなかったか覚えていない */
type IssueLook = { body: string | null; labels: readonly string[] };

export type ContinueFacts = {
  /** 送られていないか、形が合わなければ null */
  remaining: Remaining | null;
  /** 1 つ前の続きを決めたときの残り */
  before: Remaining | null;
  /** もう自動で続けた回数 */
  continued: number;
  merged: boolean;
  started: IssueLook;
  now: IssueLook;
  /** リポジトリを止めている */
  stopped: boolean;
  authorTrust: AuthorTrust;
  /** .github/CODEOWNERS の本文。ファイルが無ければ空、読めなければ null */
  codeowners: string | null;
  protection: Protection;
  /** 自動で始めてよい上限（flow/core/auto-stage.ts の autoLineOf） */
  line: AutoLine;
};
type Known = ContinueFacts & { remaining: Remaining };

/**
 * 1 つのファイルと言い切れるパス。ディレクトリ・ワイルドカード・拡張子の無い名前・説明や区切りの混ざった文は、番人のファイルを
 * 含んでいても当たらないので、言い切れないとする
 */
const isOneFile = (path: string): boolean =>
  /[^/]\.[a-z\d]+$/iu.test(path) &&
  path.split("/").every((name) => /^(?!\.{1,2}$)[\p{L}\p{N}\p{M}_.@$+~()[\]-]+$/u.test(name));

/** 本文が分からなければ、見出しの無い本文と同じに待つ */
function offScope({ remaining, started, now }: Known): boolean {
  const lines = readMarkdown(now.body ?? "");
  return !sameScope(readMarkdown(started.body ?? ""), lines) || !inCriteria(lines, remaining);
}

const tooHeavy = ({ started, now, line }: Known): boolean =>
  now.labels.includes(ALWAYS_ASK) ||
  !inAutoScope(now.labels, line) ||
  heavier(now.labels, started.labels);

function guardsTouched({ remaining: { files }, codeowners, protection }: Known): boolean {
  if (codeowners === null || protection.unread !== undefined) return true;
  const known = files.length > 0 && files.every(isOneFile);
  if (!known || protection.unreadable.length > 0) return true;
  if (ownedPaths(codeowners, files).length > 0) return true;
  const guarded = { ...protection, paths: [...MECHANISM_PATHS, ...protection.paths] };
  const touched = files.map((filename) => ({ filename, previous_filename: null }));
  return protectedFiles(guarded, { from: "", files: touched, partial: false }).length > 0;
}

function noProgress({ merged, continued, before, remaining }: Known): boolean {
  if (!merged) return true;
  return continued > 0 && (before === null || !reduced(before, remaining));
}

function held({ now, stopped }: Known): boolean {
  const flags = labelFlags(now.labels);
  return stopped || flags.human || humanHeld(flags);
}

/** Issue #2174 の「必ず人を待つ場合」の 2〜9。並びはその番号の順で、2 つ以上に当たれば先のものを答える */
const WAITS = [
  ["off-scope", offScope],
  ["too-heavy", tooHeavy],
  ["guarded-files", guardsTouched],
  ["needs-human", ({ remaining }: Known) => remaining.human],
  ["no-progress", noProgress],
  ["held", held],
  ["untrusted-author", ({ authorTrust }: Known) => authorTrust !== "trusted"],
  ["limit", ({ continued }: Known) => continued >= MAX_CONTINUES],
] as const;

export type ContinueWait = (typeof WAITS)[number][0] | "no-remaining";

/** 人を待つ場合のどれに当たるか。どれにも当たらず、続けてよければ null */
export function continueWait(facts: ContinueFacts): ContinueWait | null {
  const { remaining } = facts;
  if (remaining === null) return "no-remaining";
  return WAITS.find(([, waits]) => waits({ ...facts, remaining }))?.[0] ?? null;
}
