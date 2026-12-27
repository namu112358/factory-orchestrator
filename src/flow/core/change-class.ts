/**
 * PR の本文の `区分:` の行（docs/jobs/classify.md）の読み手と、人の承認を待たせるかの判定。
 * 本文は PR を書いた AI も書き換えられるので、読めないもの・前に「守りを弱める」と書いたものは、承認を待つ側に倒す。
 * scripts/check-change-class.ts が PR 側の版のまま、チェックを書く権限で読むので、番人のパスの外のファイルも依存も読まない
 * （test/core/harden.test.ts が確かめる）。
 */

/**
 * scripts/check-change-class.ts が GitHub Actions の名前で書くチェック。success でなければ、`.mergify.yml` が持ち主の Approve を待つ。
 * 失敗ではなく承認の待ちなので、AI に直させるチェック（rules.ts の CI_CHECK_NAMES）には入れない
 */
export const CLASS_CHECK_NAME = "change-class";

/** 重い順。docs/jobs/classify.md の表と同じ（一致は test/core/change-class.test.ts が確かめる） */
export const KINDS = [
  "守りを弱める",
  "大きい",
  "見えないがリスクが高い",
  "小さい",
  "変わらない",
] as const;
export type ChangeKind = (typeof KINDS)[number];

type Classified = { kind: ChangeKind; reason: string };

/** ひな形の説明（HTML のコメント）と、囲みの中の例は読まない */
const visibleLines = (body: string): string[] => {
  const [head, ...rest] = body.replaceAll("\r\n", "\n").split("<!--");
  const text = [head, ...rest.map((part) => part.split("-->").slice(1).join("-->"))].join("");
  let fence = "";
  return text.split("\n").filter((line) => {
    const mark = /^(?:`{3,}|~{3,})/u.exec(line)?.[0];
    if (mark === undefined) return fence === "";
    if (fence === "") fence = mark;
    else if (mark.startsWith(fence)) fence = "";
    return false;
  });
};

/** 行が 2 つ以上あれば重いほう。無いか、表に無い名前だけなら undefined */
export const classificationOf = (body: string): Classified | undefined => {
  const found = visibleLines(body).flatMap((line) => {
    const [name, ...reason] = (/^区分[:：](.*)$/u.exec(line)?.[1] ?? "").split("—");
    const kind = KINDS.find((k) => k === name!.trim());
    return kind === undefined ? [] : [{ kind, reason: reason.join("—").trim() }];
  });
  return found.toSorted((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind))[0];
};

/**
 * 「区分」と「守りを弱める」が同じ行にあるか。太字・かぎ括弧・囲み・コメント・引用・差分の形でも数える。
 * 見落とすと承認を待たずにマージされるので、classificationOf より広く読む（説明の文に当たっても、承認を待つだけで済む）
 */
export const saysWeaker = (body: string): boolean =>
  body.split(/[\r\n]/u).some((line) => line.includes("区分") && line.includes("守りを弱める"));

/** classify.md の「流れ」の 4 で、サブエージェントを呼べなかったときに付ける前置き */
const saysSelfDecided = (body: string): boolean => /書いた\s*AI\s*が決めた/u.test(body);

/** 表に無い名前の区分の行があるか（書いていないひな形の行は数えない） */
const hasUnknownKind = (body: string): boolean =>
  visibleLines(body).some((line) => {
    const name = /^区分[:：](.*)$/u.exec(line)?.[1]?.split("—")[0]?.trim() ?? "";
    return name !== "" && !KINDS.some((kind) => kind === name);
  });

const bodyReason = (body: string): string | undefined => {
  if (classificationOf(body) === undefined || hasUnknownKind(body))
    return "本文に、区分の行が無いか、読めない";
  if (saysWeaker(body)) return "区分が「守りを弱める」";
  return saysSelfDecided(body) ? "区分を、この変更を書いた AI が自分で決めている" : undefined;
};

const pastReason = (past: string | null): string | undefined => {
  if (past === null) return "本文の前の版に、読めないものがある";
  return saysWeaker(past) ? "本文の前の版で、区分が「守りを弱める」だった" : undefined;
};

/** 承認を待たせる理由。待たせなければ undefined。history は本文の過去の版で、読めなかった版は null */
export const approvalReason = (
  body: string,
  history: readonly (string | null)[],
): string | undefined =>
  bodyReason(body) ?? history.map(pastReason).find((reason) => reason !== undefined);
