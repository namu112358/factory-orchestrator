/**
 * Approve の後に、PR の中身が変わったかの判定。証拠の印（evidence.ts）と違い、文書とテストも数え、迷ったら「変わった」に倒す
 */
import * as v from "valibot";

import { byCodeUnit } from "../../flow/core/order.ts";
import { record } from "../../flow/core/schema.ts";
import { read, type Review, reviewShape } from "../../github/core/schema.ts";
import { changedPaths, type Changes, type PullCommit } from "./evidence.ts";

const reviewRows = v.array(reviewShape);

/** `GET /pulls/{n}/reviews` の答え（古い順）。読めなければ null */
export const reviewsOf = (json: unknown): Review[] | null => read(reviewRows, json);

/** reviews: その人の `APPROVED` の全部（古い順）・commit: いちばん新しいものが見た commit */
export type Approval = { login: string; reviews: readonly number[]; commit: string | null };

const OPINIONS: ReadonlySet<string | null> = new Set([
  "APPROVED",
  "CHANGES_REQUESTED",
  "DISMISSED",
]);

/** 人ごとの、今も有効な承認。コメントだけのレビューは、前の答えを消さない */
export function approvalsOf(reviews: readonly Review[]): Approval[] {
  const people = Map.groupBy(
    reviews.filter((r) => r.user.type === "User" && OPINIONS.has(r.state)),
    (r) => r.user.login ?? "",
  );
  return [...people].flatMap(([login, given]) => {
    const last = given.at(-1);
    if (login === "" || last?.state !== "APPROVED") return [];
    const ids = given.flatMap((r) => (r.state === "APPROVED" && r.id !== null ? [r.id] : []));
    return [{ login, reviews: ids, commit: last.commit_id }];
  });
}

/** approved の後に足されたのが、取り込みの commit だけか。rebase などで一覧に無ければ false */
export function mergedOnlySince(
  approved: string,
  head: string,
  commits: readonly PullCommit[],
): boolean {
  const at = commits.findIndex(({ sha }) => sha === approved);
  return (
    at !== -1 && commits.at(-1)?.sha === head && commits.slice(at + 1).every(({ merge }) => merge)
  );
}

const treeShape = record({
  truncated: v.literal(false),
  tree: v.array(record({ path: v.string(), mode: v.string(), sha: v.string() })),
});

/** 途中で切れた・読めない木は null */
function entriesOf(json: unknown) {
  const tree = read(treeShape, json)?.tree;
  return tree && new Map(tree.map((entry) => [entry.path, entry]));
}

/** どちらかの変更に出るファイルと、改名の元 */
const touched = (from: Changes, to: Changes): string[] => {
  const all = [...from, ...to].flatMap(([path, { previous }]) =>
    previous === null ? [path] : [path, previous],
  );
  return [...new Set(all)];
};

/**
 * 両方の変更に出て、中身の SHA が違うファイル。足した行を、前後の行が同じ別の場所へ移した変更は、差分では見分けられない
 * （行番号は土台の変更でも動き、移した分と打ち消し合うこともある）
 */
const contentMoved = (from: Changes, to: Changes): string[] =>
  [...from].flatMap(([path, { sha }]) => {
    const after = to.get(path);
    return after === undefined || (sha !== null && sha === after.sha) ? [] : [path];
  });

/** 1 つの commit の、土台に足した変更（比べられなければ null）と、`GET /git/trees/{commit}?recursive=1` の答え */
export type Snapshot = { changes: Changes | null; tree: unknown };

type Entries = NonNullable<ReturnType<typeof entriesOf>>;

/** changed から、変更がまるごと土台に移ったファイルを除き、差分に出ないもの（実行の権限と、改名の元の復活）を足す */
function withTrees(
  changed: readonly string[],
  [from, to]: readonly [Changes, Changes],
  [before, after]: readonly [Entries, Entries],
): string[] {
  const movedToBase = (path: string): boolean =>
    !to.has(path) && before.get(path)?.sha === after.get(path)?.sha;
  const modeChanged = touched(from, to).filter(
    (path) => before.get(path)?.mode !== after.get(path)?.mode,
  );
  return [...new Set([...changed.filter((path) => !movedToBase(path)), ...modeChanged])];
}

/**
 * 承認した commit から頭までに、中身が変わったファイル。比べられなければ null。
 * 積む PR の下の層がマージされて、変更がまるごと土台に移ったファイルは数えない。頭にまだ変更があるファイルは、中身が同じでも数える
 * （土台の変更を打ち消す取り込みを、見落とさないため）
 */
export function changedAfterApproval(
  approved: Snapshot,
  head: Snapshot,
  mergedOnly: boolean,
): string[] | null {
  const [from, to] = [approved.changes, head.changes];
  if (from === null || to === null) return null;
  const changed = [
    ...new Set([
      ...changedPaths(from, to, mergedOnly),
      ...(mergedOnly ? [] : contentMoved(from, to)),
    ]),
  ];
  const [before, after] = [entriesOf(approved.tree), entriesOf(head.tree)];
  const found = before && after ? withTrees(changed, [from, to], [before, after]) : changed;
  return found.toSorted(byCodeUnit);
}

const MAX_SHOWN = 20;

/** ファイルの名前は PR を書いた側が選べるので、コードの囲みから出さない（宛名や見出しに読ませない） */
const code = (path: string): string => `\`${path.replaceAll(/[`\s]/gu, " ")}\``;

/** 承認を外す文。files は、比べられなければ null */
export function recallMessage(commit: string | null, files: readonly string[] | null): string {
  const seen = commit === null ? "承認した commit" : `承認した commit ${commit.slice(0, 7)}`;
  if (files === null)
    return `${seen} の後に commit が足され、中身が変わったかを比べられなかったので、承認を外しました。もう一度見てください。`;
  const rest = files.length - MAX_SHOWN;
  const shown =
    files.slice(0, MAX_SHOWN).map(code).join("・") + (rest > 0 ? ` ほか ${rest} 件` : "");
  return `${seen} の後に PR の中身が変わったので、承認を外しました。もう一度見てください。変わったファイル: ${shown}`;
}
