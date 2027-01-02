/**
 * 大きい Issue を子の Issue に分ける案。リファインメントの回が `/done`（blocked）の split で渡し、オーケストレーターが
 * 子の Issue を作る。自動で進める範囲の Issue（設定「レビューする対象」の段によっては、範囲の外も）は人の承認を待たず、ほかは人が認めてから作る。案はオーケストレーターが D1 に持ち、GitHub の本文からは読まない（起票者が直せる本文を、認めた案として読まないため）。
 */
import * as v from "valibot";

import { ASSESSABLE } from "./assessment.ts";
import { LABELS } from "./labels.ts";
import { limitMs, limitOf } from "./limits.ts";
import { positiveInt, record } from "./schema.ts";
import { excluded, inAutoScope } from "./triage.ts";

/** 1 回の分割で作る Issue の数の上限 */
const MAX_CHILDREN = limitOf("split-children");

/** GitHub のコメントの上限（65,536 字）より小さくする */
const MAX_COMMENT = 60_000;

/** 自動コメントの印（隠しコメント）を本文に紛れ込ませない */
const safe = v.check((text: string) => !text.includes("<!--"), "隠しコメント（<!--）は書けない");
const line = (max: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max), v.regex(/^[^\r\n]*$/u), safe);
const lines = v.pipe(v.array(line(300)), v.minLength(1), v.maxLength(12));
const key = v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9-]{0,29}$/u));

const work = {
  goal: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(1_000), safe),
  tasks: lines,
  acceptance: lines,
};

const ChildSchema = v.strictObject({
  key,
  title: line(200),
  ...work,
  after: v.optional(v.pipe(v.array(key), v.maxLength(MAX_CHILDREN)), []),
  risk: v.picklist(ASSESSABLE.risk),
  // これより大きい子は、分けたことにならない
  effort: v.picklist(ASSESSABLE.effort.filter((name) => name !== "effort:huge")),
});

const CoverSchema = v.strictObject({
  criterion: line(300),
  by: v.pipe(v.array(key), v.minLength(1), v.maxLength(MAX_CHILDREN + 1)),
});

/** rest を covers の by で指す名前 */
const REST = "rest";

/**
 * rest: もう Epic の子である Issue を分けるとき、元の Issue に残す仕事（孫を作らず、同じ Epic に兄弟を足す）。元の Issue は
 * 足した兄弟がすべて終わってから進める。covers: 元の受入条件を、どの子が満たすか。whole: 分ける前の Issue の見立て（無ければ、
 * 自動の範囲の外とみなす）
 */
const PlanSchema = v.strictObject({
  children: v.pipe(v.array(ChildSchema), v.minLength(1), v.maxLength(MAX_CHILDREN)),
  rest: v.optional(v.strictObject(work)),
  covers: v.pipe(v.array(CoverSchema), v.minLength(1), v.maxLength(30)),
  whole: v.optional(
    v.strictObject({ risk: v.picklist(ASSESSABLE.risk), effort: v.picklist(ASSESSABLE.effort) }),
  ),
});

export type SplitPlan = v.InferOutput<typeof PlanSchema>;
export type SplitChild = SplitPlan["children"][number];

/** 人のログインと重ならない、自動で認めた印（issue_splits の approved_by と、頼みの login） */
export const AUTO_APPROVER = "(auto)";

/** 承認を待たない案が、自動で分かれるのを待つ長さ。過ぎたら、人が答えて次の回に移ったか、失敗したと見る */
export const AUTO_SPLIT_WAIT_MS = limitMs("auto-split-wait");

/** 承認を待たずに分ける理由。scope: 危険度と手間が自動の範囲・wide: 範囲の外だが、設定「レビューする対象」の段で待たない（core/auto-stage.ts） */
export type AutoReason = "scope" | "wide";

/** 危険度と手間だけで、人の承認を待たずに分けてよいか。labels は Issue に今付いているラベルで、見立てと食い違えば重い側で決める */
export function splitsAlone(plan: SplitPlan, labels: readonly string[]): boolean {
  if (plan.whole === undefined || excluded(labels)) return false;
  const { risk, effort } = plan.whole;
  return (
    inAutoScope([...labels, risk, effort]) &&
    plan.children.every((c) => inAutoScope([c.risk, c.effort]))
  );
}

/** 前の子が先に来る順。循環していれば null */
export function splitOrder(children: readonly SplitChild[]): SplitChild[] | null {
  const ordered: SplitChild[] = [];
  const done = new Set<string>();
  while (ordered.length < children.length) {
    const next = children.find((c) => !done.has(c.key) && c.after.every((k) => done.has(k)));
    if (next === undefined) return null;
    done.add(next.key);
    ordered.push(next);
  }
  return ordered;
}

function planErrors(plan: SplitPlan): string[] {
  const keys = new Set(plan.children.map((c) => c.key));
  const targets = new Set([...keys, ...(plan.rest === undefined ? [] : [REST])]);
  const errors: [boolean, string][] = [
    [keys.size !== plan.children.length, "children の key が重なっている"],
    [keys.has(REST), `children の key に ${REST} は使えない`],
    [
      plan.children.some((c) => c.after.some((k) => !keys.has(k))),
      "after が、children に無い key を指している",
    ],
    [
      plan.covers.some((c) => c.by.some((k) => !targets.has(k))),
      "covers の by が、無い key を指している",
    ],
    [
      plan.rest === undefined && plan.children.length < 2,
      "rest が無いときは children が 2 つ以上要る",
    ],
  ];
  const found = errors.filter(([hit]) => hit).map(([, text]) => text);
  if (found.length === 0 && splitOrder(plan.children) === null) return ["after が循環している"];
  return found;
}

/** 合わないところは、回が直して呼び直せるように文で返す */
export function parseSplitPlan(
  input: unknown,
): { ok: true; plan: SplitPlan } | { ok: false; errors: string[] } {
  const parsed = v.safeParse(PlanSchema, input);
  if (!parsed.success) {
    const errors = parsed.issues.map((i) => `${v.getDotPath(i) ?? "split"}: ${i.message}`);
    return { ok: false, errors: errors.slice(0, 10) };
  }
  const errors = planErrors(parsed.output);
  if (errors.length > 0) return { ok: false, errors };
  return splitComment({ issue: 1, id: "0".repeat(12), plan: parsed.output }).length > MAX_COMMENT
    ? { ok: false, errors: ["案が長すぎる（コメントに収まらない）"] }
    : { ok: true, plan: parsed.output };
}

/** 案の番号の元。回を入れるので、直した案は中身が同じでも別の番号になる */
export const splitSeed = (issue: number, run: number, plan: SplitPlan): string =>
  JSON.stringify([issue, run, plan]);

const PLAN_ID = /^[0-9a-f]{12}$/u;
const APPROVAL = /^\/split ([0-9a-f]{12})$/u;

export const PlanIdSchema = v.pipe(v.string(), v.regex(PLAN_ID));

/** 認めるコメントなら、認めた案の番号。ほかの文があるコメントは、直してほしい点を書いた答えとして扱う */
export const approvedPlan = (body: string): string | null =>
  APPROVAL.exec(body.trim())?.[1] ?? null;

const bullets = (items: readonly string[]): string[] => items.map((item) => `- ${item}`);

const workLines = (w: { goal: string; tasks: string[]; acceptance: string[] }): string[] => [
  "## 目的",
  "",
  w.goal,
  "",
  "## すること",
  "",
  ...bullets(w.tasks),
  "",
  "## 受入条件",
  "",
  ...bullets(w.acceptance),
];

const details = (summary: string, body: readonly string[]): string[] => [
  "<details>",
  `<summary>${summary}</summary>`,
  "",
  ...body,
  "",
  "</details>",
  "",
];

/** 承認を待たない理由と、範囲の外を分けたときの取り消し方 */
function autoLines(reason: AutoReason, rest: boolean): string[] {
  if (reason === "scope")
    return [
      "危険度と手間が自動で進める範囲なので、承認を待たずに分けます。することはありません。",
      "",
    ];
  const resume = rest
    ? "この Issue の本文を、折りたたみの「分ける前の本文」に戻して"
    : "この Issue の `type:epic` を外して";
  return [
    "設定「レビューする対象」が「高危険度のみ」か「不可逆のみ」で、自動で始める 1 日の上限もあるので、危険度と手間によらず、承認を待たずに分けます。することはありません。",
    "",
    `- 分けた後に取り消すなら、始まっていない子を「not planned」で閉じます。分けずに続けるなら、${resume} \`${LABELS.refine}\` を付けます。`,
  ];
}

/** 案の後に書く、これからどうなるか。auto は、承認を待たずに分ける理由（待つなら null） */
function nextLines(id: string, rest: boolean, auto: AutoReason | null): string[] {
  const command = ["  ```", `  /split ${id}`, "  ```", ""];
  if (auto !== null) {
    return [
      rest
        ? "このあと、上の Issue を同じ Epic に足します。この Issue は残りの仕事に狭め、上がすべて終わってから進めます。"
        : "このあと、この Issue は Epic（`type:epic`）になり、上の Issue がその子になります。",
      "",
      ...autoLines(auto, rest),
      "- しばらく待っても分かれなければ、次の 1 行だけのコメントで分けられます（書き込みの権限がある人だけ）。",
      "",
      ...command,
    ];
  }
  return [
    rest
      ? "認めると、上の Issue を同じ Epic に足します。この Issue は残りの仕事に狭め、上がすべて終わってから進めます。"
      : "認めると、この Issue は Epic（`type:epic`）になり、上の Issue がその子になります。",
    "",
    "### 決めてください",
    "",
    "- 認めるなら、次の 1 行だけをコメントします（書き込みの権限がある人だけ）。",
    "",
    ...command,
    "- 認めるコメントは、人が GitHub で書きます。AI が代わりに書くと、署名が付いて、承認と読まれません。",
    "- 直してほしいなら、直す点をふつうの文でコメントします。案を作り直します。",
    "",
  ];
}

/** 案のコメント。auto は、承認を待たずに分ける理由 */
export function splitComment(o: {
  issue: number;
  id: string;
  plan: SplitPlan;
  auto?: AutoReason | null;
}): string {
  const { children, rest, covers } = o.plan;
  const at = new Map<string, string>([
    ...children.map((c, i): [string, string] => [c.key, String(i + 1)]),
    [REST, "この Issue"],
  ]);
  const names = (keys: readonly string[]) => keys.map((k) => at.get(k) ?? k).join("・");
  return [
    `<!-- routines-metrics:split issue=${o.issue} plan=${o.id} -->`,
    `この Issue は、1 回の実装には大きいか、目的が 2 つ以上あるので、次の ${children.length} 個の Issue に分ける案を作りました。まだ何も作っていません。`,
    "",
    ...children.map((c, i) => {
      const after = c.after.length === 0 ? "" : `・${names(c.after)} の後`;
      return `${i + 1}. **${c.title}**（\`${c.effort}\`・\`${c.risk}\`${after}）`;
    }),
    "",
    ...nextLines(o.id, rest !== undefined, o.auto ?? null),
    ...details(
      "元の受入条件の割り当て",
      bullets(covers.map((c) => `${c.criterion} → ${names(c.by)}`)),
    ),
    ...children.flatMap((c, i) => details(`${i + 1} の中身`, workLines(c))),
    ...(rest === undefined ? [] : details("この Issue に残す仕事", workLines(rest))),
  ].join("\n");
}

const CHILD_MARK = "<!-- routines-metrics:split-child ";

/** 分割で作った子の Issue の本文か */
export const isSplitChild = (body: string): boolean => body.startsWith(CHILD_MARK);

/** 子の本文の 1 行め。作った後に答えを失ったとき、同じ子を 2 つ作らないために照らす */
export const childMarker = (issue: number, id: string, childKey: string): string =>
  `${CHILD_MARK}issue=${issue} plan=${id} key=${childKey} -->`;

/** 子の本文の 2 行め。元の Issue を書いた人を信頼できた（子を書くのは bot なので、子の書き手からは分からない） */
const TRUSTED_ORIGIN = "<!-- routines-metrics:split-origin trusted -->";

/** 分割で作った子の、元の Issue を書いた人を信頼できたか */
export type SplitOrigin = "trusted" | "untrusted";

/**
 * 子でなければ null。信頼できたと読むのは、作ったときの置き場の印だけ（案の文は外の人の本文から来うるので、ほかの所の同じ文は信じない）。
 * 整えた後は印が「元の本文」の中に移るので、読んだ最初の値を控えて使う（director/plan-line.ts）
 */
export const splitOriginOf = (body: string): SplitOrigin | null => {
  if (!body.includes(CHILD_MARK)) return null;
  return isSplitChild(body) && body.split(/\r?\n/u, 2)[1] === TRUSTED_ORIGIN
    ? "trusted"
    : "untrusted";
};

export const childBody = (issue: number, id: string, child: SplitChild, trusted: boolean): string =>
  [
    childMarker(issue, id, child.key),
    ...(trusted ? [TRUSTED_ORIGIN] : []),
    `#${issue} を分けた Issue です。`,
    "",
    ...workLines(child),
  ].join("\n");

const restMarker = (id: string): string => `<!-- routines-metrics:split-rest plan=${id} -->`;

/** GitHub の Issue の本文の上限 */
const MAX_BODY = 65_536;

/**
 * 残りの仕事に狭めた元の Issue の本文。書いた後の呼び直しでは、元の本文を重ねて包まない。
 * 上限を超えるなら元の本文を載せない（書くのは子を作った後なので、断られると先へ進めなくなる）
 */
export function restBody(
  id: string,
  rest: NonNullable<SplitPlan["rest"]>,
  before: string,
): string | null {
  if (before.startsWith(restMarker(id))) return null;
  const kept = (text: string) =>
    [restMarker(id), ...workLines(rest), "", ...details("分ける前の本文", [text])].join("\n");
  const full = kept(before);
  return full.length > MAX_BODY ? kept("長いので載せていません。編集の履歴にあります。") : full;
}

const SplitRequestSchema = record({
  kind: v.literal("split-issue"),
  issue: positiveInt,
  plan: PlanIdSchema,
  login: v.pipe(v.string(), v.minLength(1), v.maxLength(39)),
  /** 管理画面から認めた。コメントと違って Issue に跡が無いので、受け手が記録を書く */
  via: v.optional(v.literal("console")),
});

/** 写しのキューに積む、分ける頼み。認めるコメントからなら、書き手の権限は受け手が確かめる。自動なら login は AUTO_APPROVER */
export type SplitRequest = v.InferOutput<typeof SplitRequestSchema>;

export const isSplitRequest = (x: unknown): x is SplitRequest => v.is(SplitRequestSchema, x);

/** 管理画面が頼みを置いてから、本体の Worker が受けるまでの期限 */
export const SPLIT_APPROVAL_START_MS = 60_000;

/**
 * 管理画面から認めた頼みの進み（D1 の split_approvals の result）。requested: 分ける頼みを積んだ（作れたかは issue_splits で見る）・
 * finished: もう分け終えていた・stale: 画面に出ていた案が、いちばん新しい案でない・permission-unknown: 権限を GitHub に聞けなかった
 */
export type SplitApprovalResult =
  | "queued"
  | "running"
  | "requested"
  | "finished"
  | "stale"
  | "no-permission"
  | "permission-unknown"
  | "not-live"
  | "failed";

/** 記録のコメントの頭。案に 1 つなので、認めた人（by）が違っても同じものと見る */
export const approvalMarker = (issue: number, id: string): string =>
  `<!-- routines-metrics:split-approved issue=${issue} plan=${id} by=`;

/** 管理画面で認めた記録。`@` を付けないのは、押した本人に知らせを飛ばさないため */
export const approvalComment = (issue: number, id: string, login: string): string =>
  [
    `${approvalMarker(issue, id)}${login} -->`,
    `\`${login}\` さんが、分割の案 \`${id}\` を管理画面で認めました。この案のとおりに分けます。`,
  ].join("\n");

/** 記録のコメントの 1 行めにある、認めた人。読めなければ null */
export const recordedApprover = (body: string): string | null =>
  /^<!-- routines-metrics:split-approved [^\r\n]* by=([^\s]+) -->/u.exec(body)?.[1] ?? null;

/**
 * 前提を結び終えた子に付ける、着手の合図。合図の無い Issue を自動で拾わないリポジトリでも始めるため。実装の合図にしないのは、
 * 見立てが自動の範囲より重い子を、整えの後に人の番で止めるため
 */
export const CHILD_START = LABELS.refine;

/** 子に付ける優先度。`priority:p0` は人だけの印なので、いちばん近い p1 にする */
export function childPriority(labels: readonly string[]): string | null {
  if (labels.includes("priority:p0")) return "priority:p1";
  return ASSESSABLE.priority.find((name) => labels.includes(name)) ?? null;
}
