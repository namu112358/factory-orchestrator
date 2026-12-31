/**
 * PR の本文の `区分:` の行（docs/jobs/classify.md）の読み手と、人の承認を待たせるかの判定。
 * 本文は PR を書いた AI も書き換えられるので、読めないもの・前に承認を待つ区分を書いたものは、承認を待つ側に倒す。
 */

/** 重い順。docs/jobs/classify.md の表と同じ（一致は test/core/change-class.test.ts が確かめる） */
export const KINDS = [
  "守りを弱める",
  "リスクが高い",
  "費用が増える",
  "大きい",
  "小さい",
  "変わらない",
] as const;
export type ChangeKind = (typeof KINDS)[number];

const FORMER_RISKY = "見えないがリスクが高い";

/** 前の名前で書いた PR も、版を配る前の一覧に出るまで読む */
const kindOf = (name: string): ChangeKind | undefined =>
  name === FORMER_RISKY ? "リスクが高い" : KINDS.find((kind) => kind === name);

/**
 * マージの止め方。慎重型（HITL: human in the loop）は振る舞いが変わる PR を全部、自律型（HOTL: human on the loop）は守りを弱める PR・
 * リスクの高い PR・費用が増える PR だけを、持ち主に待たせる。HOOTL（human out of the loop。守りを弱める PR も人を通さない）は選べない（docs/jobs/classify.md）
 */
export type MergeMode = "hitl" | "hotl";

/** 決めていないか読めなければ、慎重型に倒す（書き忘れで、人が見ないままマージされないように） */
export const mergeModeOf = (value: string | undefined): MergeMode =>
  value === "hotl" ? "hotl" : "hitl";

/**
 * 承認の判定に渡す止め方。"hotl-capped" は、使っている支払い先のどれにも上限を付けたと持ち主が印を付けた自律型で、「費用が増える」を
 * 待たせない。印を別に渡すと、渡し忘れた所だけ答えが食い違い、慎重型にも付けられるので、1 つの値にする
 */
export type ApprovalMode = MergeMode | "hotl-capped";

/** 上限の印は "true" のときだけ数え、慎重型では効かせない */
export const approvalModeOf = (mode: MergeMode, capped: string | undefined): ApprovalMode =>
  mode === "hotl" && capped === "true" ? "hotl-capped" : mode;

const waits = (kind: ChangeKind, mode: ApprovalMode): boolean => {
  if (mode === "hitl") return kind !== "変わらない";
  if (kind === "費用が増える") return mode !== "hotl-capped";
  return kind === "守りを弱める" || kind === "リスクが高い";
};

type Classified = { kind: ChangeKind; reason: string };

const withoutComments = (body: string): string => {
  const [head, ...rest] = body.split("<!--");
  return [head, ...rest.map((part) => part.split("-->").slice(1).join("-->"))].join("");
};

/** 記号と空白を除いた文。行と「:」「—」の区切りは残す */
const bare = (text: string): string => text.replaceAll(/[^\p{L}\p{N}\r\n:：—]/gu, "");

/** ひな形の説明（HTML のコメント）と、囲みの中の例は読まない */
const visibleLines = (body: string): string[] => {
  const text = withoutComments(body.replaceAll("\r\n", "\n"));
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
    const kind = kindOf(name!.trim());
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

/** 「区分」と名前の間が、記号・「は」・括弧書きだけの形 */
const LOOSE =
  /区分(?:は|[（(][^）)\r\n]{0,40}[）)])?[^\p{L}\p{N}\r\n]*(?:見えないが)?(リスクが高い|費用が増える)/gu;

/**
 * 待つ区分の行があれば、いちばん重いもの。太字・かぎ括弧・囲み・コメント・引用・箇条書き・差分の形でも数える（saysWeaker と同じ理由）。
 * 「大きい」などは普通の言葉なので、saysWeaker ほど広げず、「区分:」（間は記号だけ）から「—」までに限る。「リスクが高い」と
 * 「費用が増える」は、表の行やコロンの無い形でも数える。行や名前の途中のコメント・記号・空白で読み落とさないように、除いた文も読む
 */
const waitingKindIn = (body: string, mode: ApprovalMode): ChangeKind | undefined => {
  const shown = withoutComments(body);
  const texts = [body, shown, bare(shown)];
  if (texts.some(saysWeaker)) return "守りを弱める";
  const found = new Set(
    texts.flatMap((text) =>
      [
        ...text.matchAll(LOOSE),
        ...text.matchAll(/区分[^\p{L}\p{N}\r\n:：]*[:：]([^—\r\n]*)/gu),
      ].flatMap(([, names]) => KINDS.filter((kind) => names!.includes(kind))),
    ),
  );
  return KINDS.find((kind) => found.has(kind) && waits(kind, mode));
};

/** classify.md の「流れ」の 4 で、サブエージェントを呼べなかったときに付ける前置き */
const saysSelfDecided = (body: string): boolean => /書いた\s*AI\s*が決めた/u.test(body);

/** 表に無い名前の区分の行があるか（書いていないひな形の行は数えない） */
const hasUnknownKind = (body: string): boolean =>
  visibleLines(body).some((line) => {
    const name = /^[^\p{L}]*区分[^\p{L}\p{N}:：]*[:：]([^—]*)/u.exec(line)?.[1]?.trim() ?? "";
    return name !== "" && kindOf(name) === undefined;
  });

const bodyReason = (body: string, mode: ApprovalMode): string | undefined => {
  if (classificationOf(body) === undefined || hasUnknownKind(body))
    return "本文に、区分の行が無いか、読めない";
  const kind = waitingKindIn(body, mode);
  if (kind !== undefined) return `区分が「${kind}」`;
  return saysSelfDecided(body) ? "区分を、この変更を書いた AI が自分で決めている" : undefined;
};

const pastReason = (past: string | null, mode: ApprovalMode): string | undefined => {
  if (past === null) return "本文の前の版に、読めないものがある";
  const kind = waitingKindIn(past, mode);
  if (kind !== undefined) return `本文の前の版で、区分が「${kind}」だった`;
  // 名前の飾りを直しただけの PR は待たせない
  return hasUnknownKind(bare(withoutComments(past)))
    ? "本文の前の版で、区分が表に無い名前だった"
    : undefined;
};

/** 承認を待たせる理由。待たせなければ undefined。history は本文の過去の版で、読めなかった版は null */
export const approvalReason = (
  body: string,
  history: readonly (string | null)[],
  mode: ApprovalMode,
): string | undefined =>
  bodyReason(body, mode) ??
  history.map((past) => pastReason(past, mode)).find((reason) => reason !== undefined);

/** 判定のチェックの題と要約。題は、このチェックが知っていること（区分での要否）だけを言う（番人のパスは別の規則が待たせる） */
export const approvalOutput = (reason: string | undefined): { title: string; summary: string } => ({
  title: reason === undefined ? "この区分では、人の承認を求めない" : "持ち主の答えを待つ",
  summary:
    reason ??
    "人を待たせる区分ではない（番人のパス（CODEOWNERS）に触っていれば、別の規則で Approve を待つ）",
});

/** ファイルごとの上限。1 件に 1 ファイルと 1 つの数でなければ投げる（ほかの形は test/scripts/complexity-ratchet.test.ts が断る） */
const maxima = (text: string): Map<string, number> => {
  const { overrides } = JSON.parse(text) as {
    overrides: { files: string[]; rules: { complexity: [string, { max: number }] } }[];
  };
  return new Map(
    overrides.map(({ files, rules }) => {
      const [file, ...more] = files;
      const { max } = rules.complexity[1];
      if (file === undefined || more.length > 0 || !Number.isInteger(max))
        throw new Error("形が違う");
      return [file, max];
    }),
  );
};

/**
 * 複雑度の例外の一覧（.oxlint-complexity.json）が main より増えたので、承認を待たせる理由。増えていなければ undefined。
 * CI で落とすと、例外を減らした PR の取り消しと急ぎの直しも通せないので、持ち主の Approve を待つ側に置く。
 * renamed は「今の名前 → main の名前」。main に一覧がまだ無ければ before は null
 */
export const exceptionReason = (
  before: string | null,
  after: string | null,
  renamed: ReadonlyMap<string, string>,
): string | undefined => {
  if (before === null) return undefined;
  if (after === null) return "複雑度の例外の一覧が無い";
  try {
    const old = maxima(before);
    const grown = [...maxima(after)].filter(
      ([file, max]) => max > (old.get(renamed.get(file) ?? file) ?? 0),
    );
    const list = grown.map(([file, max]) => `${file}: ${max}`).join("、");
    return grown.length === 0 ? undefined : `複雑度の例外が、main より増えている（${list}）`;
  } catch {
    return "複雑度の例外の一覧を読めない";
  }
};
