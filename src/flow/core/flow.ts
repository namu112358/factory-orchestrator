/**
 * 流れの定義（flow.json）を型つきで読む。コードは種類の一覧（WAIT_REASONS・DONE_OUTCOMES・JOBS・HUMAN_REASONS・PHASES・LABELS・TRIAGE_KINDS・
 * AFTER_DEPLOY_KINDS）だけを持ち、意味・文・つながりは flow.json から引く。両者が一致することは flowErrors で確かめる（test/core/flow.test.ts）
 */
import * as v from "valibot";

import data from "./flow.json" with { type: "json" };
import {
  type AfterDeployKind,
  type HumanReason,
  type Job,
  type Phase,
  type RECORD_ENDS,
  type RunEnd,
  type ScopedKind,
  SCOPED_KINDS,
  type StatusLabel,
  type TriageKind,
  type WaitKind,
  type WaitReason,
} from "./types.ts";

type Actor = "human" | "director";

/** 前後の空白だけの文字列も空として断る */
const text = (message: string) =>
  v.pipe(
    v.string(message),
    v.check((s) => s.trim() !== "", message),
  );
const repeated = (ids: readonly string[]) => [
  ...new Set(ids.filter((x, i) => ids.indexOf(x) !== i)),
];

/** ID（labels では name、ほかは id）が配列の中で重ならない */
const uniqueRows = <R extends v.GenericSchema<unknown, Record<K, string>>, K extends string>(
  schema: R,
  key: K,
) =>
  v.pipe(
    v.array(schema, "が配列でない"),
    v.check(
      (rs) => repeated(rs.map((r) => r[key])).length === 0,
      (issue) =>
        `の ${repeated((issue.input as Record<K, string>[]).map((r) => r[key])).join("・")} が重なっている`,
    ),
  );

/**
 * 束では flowErrors を使わないので、スキーマは呼ばれたときに作る（モジュールの頭で作ると、使わなくても束に残り、起動のたびに組み立てる）
 */
function flowSchema() {
  const TEXT = text("が空でない文字列でない");
  const TEXT_OR_NULL = v.nullable(text("が空でない文字列か null でない"));
  const TEXTS = v.array(TEXT, "が文字列の配列でない");
  const row = <const E extends v.ObjectEntries>(entries: E) =>
    v.strictObject(entries, "がオブジェクトでない");

  const LabelRow = row({
    name: TEXT,
    color: v.pipe(TEXT, v.regex(/^[0-9a-f]{6}$/u, "が色の形（16 進の 6 桁）でない")),
    description: TEXT,
    addedBy: TEXTS,
  });
  const JobRow = row({ id: TEXT, phase: TEXT, meaning: TEXT });
  const EndRow = row({
    id: TEXT,
    name: TEXT,
    by: v.picklist(["routine", "director"], "が routine・director のどれでもない"),
    jobs: TEXTS,
    wait: TEXT_OR_NULL,
    adds: TEXTS,
    meaning: TEXT,
  });
  const RecordEndRow = row({ id: TEXT, name: TEXT, meaning: TEXT });
  const WaitRow = row({
    id: TEXT,
    kind: TEXT_OR_NULL,
    slack: TEXT_OR_NULL,
    humanRelease: v.boolean("が真偽でない"),
    unlock: TEXT_OR_NULL,
    cause: TEXT,
    todo: TEXT,
  });
  const SlackRow = row({ id: TEXT, text: TEXT, action: TEXT });
  const TriageRow = row({
    name: TEXT,
    kind: TEXT,
    rank: v.nullable(
      v.pipe(v.number("が数か null でない"), v.integer("が整数でない"), v.minValue(0, "が負")),
    ),
    color: LabelRow.entries.color,
    description: TEXT,
  });
  const Line = row({ risk: TEXT, effort: TEXT });

  const flow = v.strictObject(
    {
      labels: uniqueRows(LabelRow, "name"),
      jobs: uniqueRows(JobRow, "id"),
      ends: uniqueRows(EndRow, "id"),
      recordEnds: uniqueRows(RecordEndRow, "id"),
      waits: uniqueRows(WaitRow, "id"),
      slack: uniqueRows(SlackRow, "id"),
      triage: uniqueRows(TriageRow, "name"),
      scope: row({ auto: Line, refine: Line, wide: Line }),
      review: row({ risk: TEXT }),
      afterDeploy: uniqueRows(row({ id: TEXT, meaning: TEXT }), "id"),
    },
    "がオブジェクトでない",
  );
  return { flow, LabelRow, JobRow, EndRow, RecordEndRow, WaitRow, SlackRow, TriageRow };
}

type Schemas = ReturnType<typeof flowSchema>;
type Row<K extends Exclude<keyof Schemas, "flow">> = v.InferOutput<Schemas[K]>;

/** 種類の一覧（types.ts）に絞る項目は、スキーマでは文字列のまま受け、一覧との一致は flowErrors が確かめる */
type Narrow<T, N> = Omit<T, keyof N> & N;

type LabelDef = Narrow<Row<"LabelRow">, { name: StatusLabel; addedBy: readonly Actor[] }>;
type JobDef = Narrow<Row<"JobRow">, { id: Job; phase: Phase }>;
/** name: 人に見せる短い言葉（管理画面）・meaning: 流れの上での意味 */
type EndDef = Narrow<
  Row<"EndRow">,
  { id: RunEnd; jobs: readonly Job[]; wait: WaitReason | null; adds: readonly StatusLabel[] }
>;
type RecordEndDef = Narrow<Row<"RecordEndRow">, { id: (typeof RECORD_ENDS)[number] }>;
/** unlock: 自動で解く条件（null なら、人がラベルを外すまで待つ）・humanRelease: 人がラベルを外して解けるか */
type WaitDef = Narrow<
  Row<"WaitRow">,
  { id: WaitReason; kind: WaitKind | null; slack: HumanReason | null }
>;
type SlackDef = Narrow<Row<"SlackRow">, { id: HumanReason }>;
/**
 * リファインメントの枠と並びの順を決めるラベルと、順を持たないラベル（UNRANKED_KINDS）。人か見立てが付ける。rank は小さいほど先
 */
type TriageDef = Narrow<Row<"TriageRow">, { kind: TriageKind }>;
/**
 * 危険度と手間の線（triage のラベルの名前。その rank 以下が内）。auto: AI が実装からマージまで進めてよい範囲。
 * refine: 待ちの並びの順で重さを分ける上限（それより重いものは、並びを分けない）。名前で持つのは、rank の並びを直しても線が静かにずれないため
 * wide: 段階が「広い」（core/auto-stage.ts）のときに、人に聞かずに実装まで進めてよい範囲
 */
export type ScopeLine = "auto" | "refine" | "wide";
/** 自動で進める上限になる線 */
export type AutoLine = Exclude<ScopeLine, "refine">;
type ScopeDef = Readonly<Record<ScopeLine, Readonly<Record<ScopedKind, string>>>>;
/** AI が作った PR に人のレビューを頼む危険度の線（triage のラベルの名前。その rank 以上が要る） */
type ReviewDef = Readonly<{ risk: string }>;
/** 配った後に確かめるときに見る記録。1 つの ID が 1 つの記録を指す */
type AfterDeployDef = Readonly<{ id: AfterDeployKind; meaning: string }>;

type Flow = {
  labels: readonly LabelDef[];
  jobs: readonly JobDef[];
  ends: readonly EndDef[];
  recordEnds: readonly RecordEndDef[];
  waits: readonly WaitDef[];
  slack: readonly SlackDef[];
  triage: readonly TriageDef[];
  scope: ScopeDef;
  review: ReviewDef;
  afterDeploy: readonly AfterDeployDef[];
};

export const FLOW = data as Flow;

const byId = <K extends string, T extends { id: K }>(rows: readonly T[]): Readonly<Record<K, T>> =>
  Object.fromEntries(rows.map((r) => [r.id, r])) as Record<K, T>;

export const JOB_DEF = byId<Job, JobDef>(FLOW.jobs);
export const END_DEF = byId<RunEnd, EndDef>(FLOW.ends);
export const WAIT_DEF = byId<WaitReason, WaitDef>(FLOW.waits);
export const SLACK_DEF = byId<HumanReason, SlackDef>(FLOW.slack);

/** flowErrors が JSON と突き合わせる */
export type CodeLists = {
  labels: readonly string[];
  /** 自動で書き足すラベル（番のラベル。終わり方の adds は JSON から足す） */
  ownLabels: readonly string[];
  jobs: readonly string[];
  phases: readonly string[];
  doneOutcomes: readonly string[];
  directorEnds: readonly string[];
  recordEnds: readonly string[];
  waits: readonly string[];
  waitKinds: readonly string[];
  slack: readonly string[];
  /** 自動で解く理由（UNLOCKS に述語があるもの） */
  selfUnlocks: readonly string[];
  triageKinds: readonly string[];
  afterDeploy: readonly string[];
};

function joinKey(at: string, key: unknown): string {
  if (typeof key === "number") return `${at}[${key}]`;
  return at === "" ? String(key) : `${at}.${String(key)}`;
}

const where = (path: readonly { key: unknown }[]): string =>
  path.reduce<string>((at, { key }) => joinKey(at, key), "") || "flow.json";

/** 知らない項目・無い項目は、strictObject の 1 つの種類の誤りなので、入力から見分ける */
function shapeError(issue: v.InferIssue<Schemas["flow"]>): string {
  const path = issue.path ?? [];
  if (issue.type === "strict_object" && path.length > 0) {
    const key = String(path.at(-1)!.key);
    const parent = where(path.slice(0, -1));
    if (issue.expected === "never") return `${parent} に知らない項目 ${key}`;
    if (issue.input === undefined) return `${parent} に ${key} が無い`;
  }
  return `${where(path)} ${issue.message}`;
}

function sameSet(what: string, got: readonly string[], want: readonly string[]): string[] {
  const g = new Set(got);
  const w = new Set(want);
  return [
    ...[...w].filter((x) => !g.has(x)).map((x) => `${what} に ${x} が無い`),
    ...[...g].filter((x) => !w.has(x)).map((x) => `${what} の ${x} はコードに無い`),
  ];
}

function within(
  what: string,
  got: readonly (string | null)[],
  allowed: readonly string[],
): string[] {
  return got
    .filter((x): x is string => x !== null && !allowed.includes(x))
    .map((x) => `${what} の ${x} は知らない値`);
}

export function flowErrors(raw: unknown, code: CodeLists): string[] {
  const shape = v.safeParse(flowSchema().flow, raw);
  if (!shape.success) return shape.issues.map(shapeError);
  const f = raw as Flow;
  const labelNames = f.labels.map((l) => l.name);
  const adds = f.ends.flatMap((e) => e.adds);
  const directorAdds = new Set([...code.ownLabels, ...adds]);
  return [
    ...sameSet("labels", labelNames, code.labels),
    ...f.labels.flatMap((l) => [
      ...within(`labels ${l.name} の addedBy`, l.addedBy, ["human", "director"]),
      ...(l.addedBy.includes("director") === directorAdds.has(l.name)
        ? []
        : [`labels ${l.name} の addedBy の director が、オーケストレーターが書くかと合わない`]),
    ]),
    ...sameSet(
      "jobs",
      f.jobs.map((j) => j.id),
      code.jobs,
    ),
    ...within(
      "jobs の phase",
      f.jobs.map((j) => j.phase),
      code.phases,
    ),
    ...endErrors(f, code),
    ...sameSet(
      "waits",
      f.waits.map((w) => w.id),
      code.waits,
    ),
    ...f.waits.flatMap((w) => [
      ...within(`waits ${w.id} の kind`, [w.kind], code.waitKinds),
      ...within(`waits ${w.id} の slack`, [w.slack], code.slack),
      ...((w.unlock !== null) === code.selfUnlocks.includes(w.id)
        ? []
        : [`waits ${w.id} の unlock が、自動で解くか（UNLOCKS）と合わない`]),
      ...(w.humanRelease || w.unlock !== null ? [] : [`waits ${w.id} は人も自動でも解けない`]),
    ]),
    ...sameSet(
      "slack",
      f.slack.map((s) => s.id),
      code.slack,
    ),
    ...triageErrors(f, labelNames, code),
    ...sameSet(
      "afterDeploy",
      f.afterDeploy.map((a) => a.id),
      code.afterDeploy,
    ),
  ];
}

function endErrors(f: Flow, code: CodeLists): string[] {
  return [
    ...sameSet(
      "ends（routine）",
      f.ends.filter((e) => e.by === "routine").map((e) => e.id),
      code.doneOutcomes,
    ),
    ...sameSet(
      "ends（director）",
      f.ends.filter((e) => e.by === "director").map((e) => e.id),
      code.directorEnds,
    ),
    ...sameSet(
      "recordEnds",
      f.recordEnds.map((e) => e.id),
      code.recordEnds,
    ),
    ...f.ends.flatMap((e) => [
      ...within(`ends ${e.id} の jobs`, e.jobs, code.jobs),
      ...within(`ends ${e.id} の wait`, [e.wait], code.waits),
      ...within(`ends ${e.id} の adds`, e.adds, code.labels),
      ...(e.by === "routine" && e.jobs.length === 0 ? [`ends ${e.id} を受ける仕事が無い`] : []),
      ...(e.by === "director" && e.jobs.length > 0
        ? [`ends ${e.id} はオーケストレーターの終わり方なので仕事を持たない`]
        : []),
    ]),
  ];
}

/** 順を持たない（rank が null の）kind */
const UNRANKED_KINDS: readonly TriageKind[] = ["exclude", "pair"];

function triageErrors(f: Flow, labelNames: readonly string[], code: CodeLists): string[] {
  const rows = f.triage.flatMap((t) => [
    ...within(`triage ${t.name} の kind`, [t.kind], code.triageKinds),
    ...((t.rank === null) === UNRANKED_KINDS.includes(t.kind)
      ? []
      : [`triage ${t.name} の rank は、${UNRANKED_KINDS.join("・")} だけ null にする`]),
    ...(labelNames.includes(t.name) ? [`triage ${t.name} は labels と重なっている`] : []),
  ]);
  return [...rows, ...scopeErrors(f), ...reviewErrors(f)];
}

function reviewErrors(f: Flow): string[] {
  const t = f.triage.find((r) => r.name === f.review.risk);
  return t?.kind === "risk" ? [] : [`review.risk の ${f.review.risk} は triage の risk に無い`];
}

function scopeErrors(f: Flow): string[] {
  const rankOf = (line: ScopeLine, kind: ScopedKind): number | null => {
    const t = f.triage.find((r) => r.name === f.scope[line][kind]);
    return t?.kind === kind ? t.rank : null;
  };
  return SCOPED_KINDS.flatMap((kind) => {
    const missing = (["auto", "refine", "wide"] as const)
      .filter((line) => rankOf(line, kind) === null)
      .map((line) => `scope.${line}.${kind} の ${f.scope[line][kind]} は triage の ${kind} に無い`);
    if (missing.length > 0) return missing;
    return (["refine", "wide"] as const)
      .filter((line) => rankOf("auto", kind)! > rankOf(line, kind)!)
      .map((line) => `scope.auto.${kind} が scope.${line}.${kind} より重い`);
  });
}
