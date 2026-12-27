/**
 * PR の本文の `区分:` の行（docs/jobs/classify.md）の読み手と、人の承認を待たせるかの判定。
 * 本文は PR を書いた AI も書き換えられるので、読めないもの・前に「守りを弱める」と書いたものは、承認を待つ側に倒す。
 */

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

/** 行が 2 つ以上あれば重いほう。無い・表に無い名前なら undefined */
export const classificationOf = (body: string): Classified | undefined => {
  const found = visibleLines(body).flatMap((line) => {
    const [name, ...reason] = (/^区分[:：](.*)$/u.exec(line)?.[1] ?? "").split("—");
    const kind = KINDS.find((k) => k === name!.trim());
    return kind === undefined ? [] : [{ kind, reason: reason.join("—").trim() }];
  });
  return found.toSorted((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind))[0];
};

/**
 * 「守りを弱める」と書いた行があるか。囲み・コメント・引用の中も、差分の形（行の頭の + と -）も数える。
 * 見落とすと承認を待たずにマージされるので、classificationOf より広く読む
 */
export const saysWeaker = (body: string): boolean =>
  body.split(/[\r\n]/u).some((line) => /^[\s>+*-]*区分\s*[:：]\s*守りを弱める/u.test(line));

/** classify.md の「流れ」の 4 で、サブエージェントを呼べなかったときに付ける前置き */
export const SELF_DECIDED = "書いた AI が決めた";

const bodyReason = (body: string): string | undefined => {
  const found = classificationOf(body);
  if (found === undefined) return "本文に、区分の行が無いか、読めない";
  if (saysWeaker(body)) return "区分が「守りを弱める」";
  return found.reason.startsWith(SELF_DECIDED)
    ? "区分を、この変更を書いた AI が自分で決めている"
    : undefined;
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
