import * as v from "valibot";

import { LABELS } from "../../flow/core/labels.ts";
import { isMark, login, loginKey } from "../../flow/core/person.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { isSplitChild } from "../../flow/core/split.ts";
import { id, isoTime, nested, present, read, rows, text } from "./schema.ts";

/**
 * 開いているのに担当者が空の Issue に、担当者を入れる頼み。受け口（ingest）と毎時の突き合わせ（reconcile）が積み、
 * 写しの受け手（dispatch）が Issue を引き直して書く。だれがラベルを付けたかは載せない（突き合わせからは分からないので、どちらの
 * 頼みでも、受け手が Issue の出来事から読む）。kind は、作業中の Issue だけを扱っていたときの名前のまま（替えると、配る前後で
 * キューに残った頼みを、もう一方の版が受けられない）
 */
const WorkingAssigneeRequestSchema = record({
  kind: v.literal("working-assignee"),
  issue: positiveInt,
});

export type WorkingAssigneeRequest = v.InferOutput<typeof WorkingAssigneeRequestSchema>;

export const isWorkingAssigneeRequest = (x: unknown): x is WorkingAssigneeRequest =>
  v.is(WorkingAssigneeRequestSchema, x);

const issueFields = {
  number: id,
  /** PR の行は、この欄がある（値は問わない） */
  pull_request: v.optional(v.unknown()),
  state: text,
  labels: rows(nested({ name: text })),
  /** 読めない担当者も 1 人と数える（いるかもしれない人に足さない） */
  assignees: rows(nested({ login: text })),
  user: nested({ login: text }),
  body: text,
};

const issueShape = record(issueFields);

function unassigned(issue: v.InferOutput<typeof issueShape>): boolean {
  return issue.state === "open" && issue.pull_request === undefined && issue.assignees.length === 0;
}

/** 付いたら、空の担当者を確かめるラベル */
const STARTS: ReadonlySet<string | null> = new Set([
  LABELS.implement,
  LABELS.refine,
  LABELS.research,
  LABELS.working,
]);

const OPENS: ReadonlySet<string | null> = new Set(["opened", "reopened"]);

const eventShape = record({
  action: text,
  label: nested({ name: text }),
  issue: record(issueFields),
});

/**
 * `issues` の Webhook から積む頼み。担当者を外した出来事では積まない（人が担当者を替える途中で、外した直後の空に書かないため。
 * 空のまま残れば、毎時の突き合わせが拾う）
 */
export function workingAssigneeRequestOf(
  event: string,
  payload: unknown,
): WorkingAssigneeRequest | null {
  if (event !== "issues") return null;
  const p = read(eventShape, payload);
  if (p === null || p.issue.number === null || !unassigned(p.issue)) return null;
  const started = OPENS.has(p.action) || (p.action === "labeled" && STARTS.has(p.label.name));
  return started ? { kind: "working-assignee", issue: p.issue.number } : null;
}

/** 開いている Issue の一覧（`GET /repos/{owner}/{repo}/issues?state=open` のすべてのページの行）から、頼みを作る */
export const workingAssigneeRequests = (json: readonly unknown[]): WorkingAssigneeRequest[] =>
  v
    .parse(rows(issueShape), json)
    .filter(present)
    .flatMap((r) =>
      r.number !== null && unassigned(r) ? [{ kind: "working-assignee", issue: r.number }] : [],
    );

/**
 * author: 作った人（bot なら null）。splitChild: 本文が、分割で作った子のものか。working・human: `state:working`・`next:human` が
 * 付いているか
 */
export type Unassigned = {
  author: string | null;
  splitChild: boolean;
  working: boolean;
  human: boolean;
};

/** `GET /issues/{n}` の答えが、今も担当者の要る姿なら、その Issue。要らなければ null */
export function needsAssignee(json: unknown): Unassigned | null {
  const issue = read(issueShape, json);
  if (issue === null || !unassigned(issue)) return null;
  const has = (name: string) => issue.labels.some((l) => l?.name === name);
  return {
    author: login(issue.user.login),
    splitChild: isSplitChild(issue.body ?? ""),
    working: has(LABELS.working),
    human: has(LABELS.human),
  };
}

/** `GET /issues/{n}` の答えから、その Issue を受け持つ人。担当者（人だけ）、作った人（人なら）の順 */
export function keepersOf(json: unknown): (string | null)[] {
  const issue = read(issueShape, json);
  if (issue === null) return [];
  return [...issue.assignees.map((a) => login(a?.login)), login(issue.user.login)];
}

const issueEventRows = rows(
  record({
    event: text,
    label: nested({ name: text }),
    actor: nested({ login: text }),
    created_at: isoTime,
  }),
);

/**
 * `GET /issues/{n}/events` の行（古い順）から、実装の札を最後に付けた人。いなければ null。bot が付けた札（整えの後にオーケストレーターが
 * 付けるもの）は飛ばす（回の持ち主の決め方と同じ。src/flow/core/person.ts の noteOwner）
 */
export function lastMarker(events: readonly unknown[]): string | null {
  const last = v
    .parse(issueEventRows, events)
    .filter(present)
    .findLast(
      (r) => r.event === "labeled" && isMark(r.label.name) && login(r.actor.login) !== null,
    );
  return login(last?.actor.login);
}

/** 人が担当者を外してから、別の人を入れ終えるのを待つ時間 */
const UNASSIGNED_WAIT_MS = 5 * 60_000;

/** 同じ行から、担当者が最後に外された後に待つ残りの時間。待たなくてよければ 0 */
export function unassignedWait(events: readonly unknown[], now: number): number {
  const at = v
    .parse(issueEventRows, events)
    .filter(present)
    .findLast((r) => r.event === "unassigned")?.created_at;
  if (at === undefined || at === null) return 0;
  // GitHub の時計が進んでいても、待つのは上限まで
  return Math.min(UNASSIGNED_WAIT_MS, Math.max(0, at + UNASSIGNED_WAIT_MS - now));
}

/** 試す順の人。同じ人は 1 回だけ */
export function assigneeCandidates(people: readonly (string | null)[]): string[] {
  const byKey = new Map<string, string>();
  for (const name of people)
    if (name !== null && !byKey.has(loginKey(name))) byKey.set(loginKey(name), name);
  return [...byKey.values()];
}

export function noAssigneeComment(working: boolean): string {
  const done = working
    ? `\`${LABELS.working}\` を外し、\`${LABELS.human}\` を付けました`
    : `\`${LABELS.human}\` を付けました`;
  return [
    "<!-- routines-metrics:no-assignee -->",
    `担当者にできる人が見つからないので、${done}。担当者のいないまま作業は進めません。`,
    "",
    `- この Issue の担当者（Assignees）を決めてから、\`${LABELS.human}\` を外してください。`,
    ...(working ? [`- 会話で続けるなら、\`${LABELS.working}\` も付け直してください。`] : []),
  ].join("\n");
}
