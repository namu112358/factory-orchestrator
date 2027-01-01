/**
 * PR の本文の `区分:` の行（docs/jobs/classify.md）の読み手と、人の承認を待たせるかの判定。
 * 本文は PR を書いた AI も書き換えられるので、読めないもの・前に承認を待つ区分を書いたものは、承認を待つ側に倒す。
 */

/** 重い順。docs/jobs/classify.md の表と同じ（一致は test/core/change-class.test.ts が確かめる） */
export const KINDS = [
  "守りを弱める",
  "リスクが高い",
  "重いが取り消せる",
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

/** 迷ったときの進め方。慎重型（hitl）は人に聞き、自律型（hotl）は AI が決める（docs/jobs/doubt.md）。台帳の前の値でもある */
export type MergeMode = "hitl" | "hotl";

/**
 * 設定「レビューする対象」の値ごとに、持ち主に待たせるいちばん軽い区分。KINDS の並びで、それより重い区分も全部待たせる
 * （上の段で待たない PR が、下の段で待つことが無い）。「守りを弱める」も待たせない段は選べない（docs/jobs/classify.md）
 */
const LIGHTEST_WAITING = {
  all: "変わらない",
  behavior: "小さい",
  "high-risk": "重いが取り消せる",
  irreversible: "リスクが高い",
} as const satisfies Record<string, ChangeKind>;
export type ReviewScope = keyof typeof LIGHTEST_WAITING;

/** 承認の判定に渡す止め方。"hotl" は、支払い先の上限を確かめていない前の自律型で、「費用が増える」も待たせる */
export type ApprovalMode = ReviewScope | "hotl";

const isScope = (value: string | undefined): value is ReviewScope =>
  value !== undefined && Object.hasOwn(LIGHTEST_WAITING, value);

/** 選んでいないときと、前の値の "hitl"・知らない値は behavior に倒す（書き損じで、人が見ないままマージされないように）。上限の印は "hotl" の "true" だけ数える */
export const approvalModeOf = (
  value: string | undefined,
  capped: string | undefined,
): ApprovalMode => {
  if (value === "hotl") return capped === "true" ? "high-risk" : "hotl";
  return isScope(value) ? value : "behavior";
};

/** 承認のほかの判定が読む段。支払い先の上限を確かめるまでは、前の自律型でも自動を広げない */
export const reviewScopeOf = (mode: ApprovalMode): ReviewScope =>
  mode === "hotl" ? "behavior" : mode;

const asksPeople = (mode: ApprovalMode): boolean => mode === "all" || mode === "behavior";

export const mergeModeOf = (mode: ApprovalMode): MergeMode => (asksPeople(mode) ? "hitl" : "hotl");

const waits = (kind: ChangeKind, mode: ApprovalMode): boolean => {
  const lightest = mode === "hotl" ? "費用が増える" : LIGHTEST_WAITING[mode];
  return KINDS.indexOf(kind) <= KINDS.indexOf(lightest);
};

/** 今の設定で、持ち主の Approve を待つ区分（`/claim` の approval_kinds） */
export const waitingKinds = (mode: ApprovalMode): ChangeKind[] =>
  KINDS.filter((kind) => waits(kind, mode));

type Waits = (kind: ChangeKind) => boolean;

type Classified = { kind: ChangeKind; reason: string };

const withoutComments = (body: string): string => {
  const [head, ...rest] = body.split("<!--");
  return [head, ...rest.map((part) => part.split("-->").slice(1).join("-->"))].join("");
};

/** 記号と空白を除いた文。行と「:」「—」の区切りは残す */
const bare = (text: string): string => text.replaceAll(/[^\p{L}\p{N}\r\n:：—]/gu, "");

/** ひな形の説明（HTML のコメント）と、囲みの中の例は読まない */
export const visibleLines = (body: string): string[] => {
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
  /区分(?:は|[（(][^）)\r\n]{0,40}[）)])?[^\p{L}\p{N}\r\n]*(?:見えないが)?(リスクが高い|重いが取り消せる|費用が増える)/gu;

/**
 * 待つ区分の行があれば、いちばん重いもの。太字・かぎ括弧・囲み・コメント・引用・箇条書き・差分の形でも数える（saysWeaker と同じ理由）。
 * 「大きい」などは普通の言葉なので、saysWeaker ほど広げず、「区分:」（間は記号だけ）から「—」までに限る。LOOSE の区分は、表の行やコロンの無い形でも数える。行や名前の途中のコメント・記号・空白で読み落とさないように、除いた文も読む
 */
const waitingKindIn = (body: string, waitsFor: Waits): ChangeKind | undefined => {
  const shown = withoutComments(body);
  const texts = [body, shown, bare(shown)];
  const found = new Set<ChangeKind>(
    texts.flatMap((text) =>
      [
        ...text.matchAll(LOOSE),
        ...text.matchAll(/区分[^\p{L}\p{N}\r\n:：]*[:：]([^—\r\n]*)/gu),
      ].flatMap(([, names]) => KINDS.filter((kind) => names!.includes(kind))),
    ),
  );
  if (texts.some(saysWeaker)) found.add("守りを弱める");
  return KINDS.find((kind) => found.has(kind) && waitsFor(kind));
};

/** classify.md の「流れ」の 4 で、サブエージェントを呼べなかったときに付ける前置き */
const saysSelfDecided = (body: string): boolean => /書いた\s*AI\s*が決めた/u.test(body);

/** 表に無い名前の区分の行があるか（書いていないひな形の行は数えない） */
const hasUnknownKind = (body: string): boolean =>
  visibleLines(body).some((line) => {
    const name = /^[^\p{L}]*区分[^\p{L}\p{N}:：]*[:：]([^—]*)/u.exec(line)?.[1]?.trim() ?? "";
    return name !== "" && kindOf(name) === undefined;
  });

const bodyReason = (body: string, waitsFor: Waits): string | undefined => {
  if (classificationOf(body) === undefined || hasUnknownKind(body))
    return "本文に、区分の行が無いか、読めない";
  const kind = waitingKindIn(body, waitsFor);
  if (kind !== undefined) return `区分が「${kind}」`;
  return saysSelfDecided(body) ? "区分を、この変更を書いた AI が自分で決めている" : undefined;
};

const pastReason = (past: string | null, waitsFor: Waits): string | undefined => {
  if (past === null) return "本文の前の版に、読めないものがある";
  const kind = waitingKindIn(past, waitsFor);
  if (kind !== undefined) return `本文の前の版で、区分が「${kind}」だった`;
  // 名前の飾りを直しただけの PR は待たせない
  return hasUnknownKind(bare(withoutComments(past)))
    ? "本文の前の版で、区分が表に無い名前だった"
    : undefined;
};

type History = readonly (string | null)[];

const reasonIn = (body: string, history: History, waitsFor: Waits): string | undefined =>
  bodyReason(body, waitsFor) ??
  history.map((past) => pastReason(past, waitsFor)).find((reason) => reason !== undefined);

/** 承認を待たせる理由。待たせなければ undefined。history は本文の過去の版で、読めなかった版は null */
export const approvalReason = (
  body: string,
  history: History,
  mode: ApprovalMode,
): string | undefined => reasonIn(body, history, (kind) => waits(kind, mode));

/** 承認済みの方針（Issue #1822）で、待たせなくてよい区分。費用は、方針でなく予算の枠で決める */
const COVERED: ReadonlySet<ChangeKind> = new Set([
  "守りを弱める",
  "リスクが高い",
  "重いが取り消せる",
]);

/** 本文・コメントを除いた文・記号も除いた文。どれかに当たれば数える（見落とすと、待つべき PR を通す） */
const says = (text: string, found: (form: string) => boolean): boolean =>
  [text, withoutComments(text), bare(withoutComments(text))].some(found);

const POLICY_LINE =
  /^方針[:：]\s*`?([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})`?\s*の範囲内\s*—\s*\S/u;

/** `方針: <ID> の範囲内 — <理由>` の行の ID。形の違う行か、別の ID の行が混ざれば undefined */
const policyIn = (body: string): string | undefined => {
  const ids = visibleLines(body)
    .filter((line) => /^[^\p{L}]*方針[^\p{L}\p{N}:：]*[:：]/u.test(line))
    .map((line) => POLICY_LINE.exec(line)?.[1]);
  return new Set(ids).size === 1 ? ids[0] : undefined;
};

/**
 * 方針が有効なら待たせなくてよい PR が、本文で指す方針の ID。方針では外せない理由が 1 つでもあるか、もともと待たせない PR なら undefined。
 * 方針が本物で有効かと、結ぶ Issue は、呼ぶ側が確かめる。範囲に収まるかは本文を信じる（docs/design/worker.md の「承認の要否のチェック」）
 */
export const policyOf = (
  body: string,
  history: History,
  mode: ApprovalMode,
): string | undefined => {
  if (asksPeople(mode) || approvalReason(body, history, mode) === undefined) return undefined;
  const outside = (text: string | null) => text === null || says(text, (t) => t.includes("範囲外"));
  if ([body, ...history].some(outside) || says(body, saysSelfDecided)) return undefined;
  const left = reasonIn(body, history, (kind) => waits(kind, mode) && !COVERED.has(kind));
  return left === undefined ? policyIn(body) : undefined;
};

/** 承認の要否の答え。reason は待たせる理由（待たせなければ undefined）、policy は、待たせないことにした方針の ID */
export type ApprovalAnswer = { reason: string | undefined; policy?: string | undefined };

/** 判定のチェックの題と要約。題は、このチェックが知っていること（区分での要否）だけを言う（番人のパスは別の規則が待たせる） */
export const approvalOutput = ({ reason, policy }: ApprovalAnswer) => {
  const passed =
    policy === undefined ? "人を待たせる区分ではない" : `承認済みの方針 ${policy} の範囲内`;
  return {
    title: reason === undefined ? "この区分では、人の承認を求めない" : "持ち主の答えを待つ",
    summary:
      reason ?? `${passed}（番人のパス（CODEOWNERS）に触っていれば、別の規則で Approve を待つ）`,
  };
};

/** 区分の待ちを、どの方針で外したか */
export type PassedPolicy = { id: string } | "なし" | "不明";

/** 書いた後のチェックから読む。今の approvalOutput が作らない要約は、方針で通したかを言えないので「不明」 */
export const passedPolicy = (conclusion: unknown, summary: unknown): PassedPolicy => {
  if (conclusion === "neutral") return "なし";
  if (conclusion !== "success" || typeof summary !== "string") return "不明";
  const id = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/u.exec(summary)?.[0];
  if (approvalOutput({ reason: undefined, policy: id }).summary !== summary) return "不明";
  return id === undefined ? "なし" : { id };
};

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
