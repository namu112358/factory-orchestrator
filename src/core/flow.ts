/**
 * 流れの定義（flow.json）を型つきで読む。コードは種類の一覧（WAIT_REASONS・DONE_OUTCOMES・JOBS・HUMAN_REASONS・PHASES・LABELS）
 * だけを持ち、意味・文・つながりは flow.json から引く。両者が一致することは flowErrors で確かめる（test/core/flow.test.ts）
 */
import data from "./flow.json" with { type: "json" };
import type { Phase, WaitKind } from "./label-of.ts";
import type { RunEnd, WaitReason } from "./plan.ts";
import type { HumanReason } from "./slack.ts";
import type { Job, StatusLabel } from "./types.ts";

export type Actor = "human" | "director";

export type LabelDef = {
  name: StatusLabel;
  color: string;
  description: string;
  addedBy: readonly Actor[];
};
export type JobDef = { id: Job; phase: Phase; meaning: string };
export type EndDef = {
  id: RunEnd;
  by: "routine" | "director";
  jobs: readonly Job[];
  wait: WaitReason | null;
  adds: readonly StatusLabel[];
  meaning: string;
};
/** unlock: 係が自分で解く条件（null なら、人がラベルを外すまで待つ）・humanRelease: 人がラベルを外して解けるか */
export type WaitDef = {
  id: WaitReason;
  kind: WaitKind | null;
  slack: HumanReason | null;
  humanRelease: boolean;
  unlock: string | null;
  cause: string;
  todo: string;
};
export type SlackDef = { id: HumanReason; text: string; action: string };

export type Flow = {
  labels: readonly LabelDef[];
  jobs: readonly JobDef[];
  ends: readonly EndDef[];
  waits: readonly WaitDef[];
  slack: readonly SlackDef[];
};

export const FLOW = data as Flow;

const byId = <K extends string, T extends { id: K }>(rows: readonly T[]): Readonly<Record<K, T>> =>
  Object.fromEntries(rows.map((r) => [r.id, r])) as Record<K, T>;

export const JOB_DEF = byId<Job, JobDef>(FLOW.jobs);
export const END_DEF = byId<RunEnd, EndDef>(FLOW.ends);
export const WAIT_DEF = byId<WaitReason, WaitDef>(FLOW.waits);
export const SLACK_DEF = byId<HumanReason, SlackDef>(FLOW.slack);

/** コードが持つ種類の一覧（flowErrors が JSON と突き合わせる） */
export type CodeLists = {
  labels: readonly string[];
  /** 係が書き足すラベル（番のラベル。終わり方の adds は JSON から足す） */
  ownLabels: readonly string[];
  jobs: readonly string[];
  phases: readonly string[];
  doneOutcomes: readonly string[];
  directorEnds: readonly string[];
  waits: readonly string[];
  waitKinds: readonly string[];
  slack: readonly string[];
  /** 係が自分で解く理由（UNLOCKS に述語があるもの） */
  selfUnlocks: readonly string[];
};

type Field = "text" | "text?" | "bool" | "texts" | readonly (string | null)[];

const SHAPE: Readonly<Record<keyof Flow, Readonly<Record<string, Field>>>> = {
  labels: { name: "text", color: "text", description: "text", addedBy: "texts" },
  jobs: { id: "text", phase: "text", meaning: "text" },
  ends: {
    id: "text",
    by: ["routine", "director"],
    jobs: "texts",
    wait: "text?",
    adds: "texts",
    meaning: "text",
  },
  waits: {
    id: "text",
    kind: "text?",
    slack: "text?",
    humanRelease: "bool",
    unlock: "text?",
    cause: "text",
    todo: "text",
  },
  slack: { id: "text", text: "text", action: "text" },
};

const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function fieldError(v: unknown, f: Field): string | null {
  if (f === "text") return isText(v) ? null : "空でない文字列でない";
  if (f === "text?") return v === null || isText(v) ? null : "空でない文字列か null でない";
  if (f === "bool") return typeof v === "boolean" ? null : "真偽でない";
  if (f === "texts") return Array.isArray(v) && v.every(isText) ? null : "文字列の配列でない";
  return f.includes(v as string | null) ? null : `${f.join("・")} のどれでもない`;
}

/** 形の誤り（欠けた項目・知らない項目・型・重なった ID）。ID は labels では name、ほかは id */
function shapeErrors(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null) return ["オブジェクトでない"];
  const errors: string[] = [];
  const top = raw as Record<string, unknown>;
  for (const key of Object.keys(top)) {
    if (!Object.hasOwn(SHAPE, key)) errors.push(`知らない項目 ${key}`);
  }
  for (const [section, fields] of Object.entries(SHAPE)) {
    const rows = top[section];
    if (!Array.isArray(rows)) {
      errors.push(`${section} が配列でない`);
      continue;
    }
    const ids = new Set<string>();
    rows.forEach((row: unknown, i) => {
      const at = `${section}[${i}]`;
      if (typeof row !== "object" || row === null || Array.isArray(row)) {
        errors.push(`${at} がオブジェクトでない`);
        return;
      }
      const r = row as Record<string, unknown>;
      for (const key of Object.keys(r)) {
        if (!Object.hasOwn(fields, key)) errors.push(`${at} に知らない項目 ${key}`);
      }
      for (const [key, f] of Object.entries(fields)) {
        if (!Object.hasOwn(r, key)) errors.push(`${at} に ${key} が無い`);
        else {
          const e = fieldError(r[key], f);
          if (e !== null) errors.push(`${at}.${key} が${e}`);
        }
      }
      const id = r[section === "labels" ? "name" : "id"];
      if (typeof id === "string") {
        if (ids.has(id)) errors.push(`${section} の ${id} が重なっている`);
        ids.add(id);
      }
    });
  }
  return errors;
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

/** flow.json の誤り（形と、コードの一覧との食い違い）。無ければ空 */
export function flowErrors(raw: unknown, code: CodeLists): string[] {
  const shape = shapeErrors(raw);
  if (shape.length > 0) return shape;
  const f = raw as Flow;
  const labelNames = f.labels.map((l) => l.name);
  const adds = f.ends.flatMap((e) => e.adds);
  const directorAdds = new Set([...code.ownLabels, ...adds]);
  return [
    ...sameSet("labels", labelNames, code.labels),
    ...f.labels.flatMap((l) => [
      ...within(`labels ${l.name} の addedBy`, l.addedBy, ["human", "director"]),
      ...(/^[0-9a-f]{6}$/.test(l.color) ? [] : [`labels ${l.name} の色が 6 桁の 16 進でない`]),
      ...(l.addedBy.includes("director") === directorAdds.has(l.name)
        ? []
        : [`labels ${l.name} の addedBy の director が、係が書くかと合わない`]),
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
    ...f.ends.flatMap((e) => [
      ...within(`ends ${e.id} の jobs`, e.jobs, code.jobs),
      ...within(`ends ${e.id} の wait`, [e.wait], code.waits),
      ...within(`ends ${e.id} の adds`, e.adds, code.labels),
      ...(e.by === "routine" && e.jobs.length === 0 ? [`ends ${e.id} を受ける仕事が無い`] : []),
      ...(e.by === "director" && e.jobs.length > 0
        ? [`ends ${e.id} は係の終わり方なので仕事を持たない`]
        : []),
    ]),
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
        : [`waits ${w.id} の unlock が、係が自分で解くか（UNLOCKS）と合わない`]),
      ...(w.humanRelease || w.unlock !== null ? [] : [`waits ${w.id} は人も係も解けない`]),
    ]),
    ...sameSet(
      "slack",
      f.slack.map((s) => s.id),
      code.slack,
    ),
  ];
}
