import * as v from "valibot";

import { LABELS } from "../../flow/core/labels.ts";
import { isMark, login, loginKey } from "../../flow/core/person.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { id, nested, present, read, rows, text } from "./schema.ts";

/**
 * 作業中（`state:working`）なのに担当者が空の Issue に、担当者を入れる頼み。受け口（ingest）と毎時の突き合わせ（reconcile）が積み、
 * 写しの受け手（dispatch）が Issue を引き直して書く。だれがラベルを付けたかは載せない（突き合わせからは分からないので、どちらの
 * 頼みでも、受け手が Issue の出来事から読む）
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
};

const issueShape = record(issueFields);

function unassigned(issue: v.InferOutput<typeof issueShape>): boolean {
  if (issue.state !== "open" || issue.pull_request !== undefined) return false;
  return issue.assignees.length === 0 && issue.labels.some((l) => l?.name === LABELS.working);
}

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
  const started =
    p.action === "opened" || (p.action === "labeled" && p.label.name === LABELS.working);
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

/** `GET /issues/{n}` の答えが、今も担当者の要る姿なら、作った人（bot なら null）。要らなければ null */
export function needsAssignee(json: unknown): { author: string | null } | null {
  const issue = read(issueShape, json);
  return issue !== null && unassigned(issue) ? { author: login(issue.user.login) } : null;
}

const labeledShape = record({
  event: text,
  label: nested({ name: text }),
  actor: nested({ login: text }),
});

const startsWork = (name: string | null): boolean =>
  name === LABELS.working || name === LABELS.refine || isMark(name);

/** `GET /issues/{n}/events` の行（古い順）から、作業中のラベルか着手の札を最後に付けた人。いない・bot なら null */
export function lastWorker(events: readonly unknown[]): string | null {
  const last = v
    .parse(rows(labeledShape), events)
    .filter(present)
    .findLast((r) => r.event === "labeled" && startsWork(r.label.name));
  return login(last?.actor.login);
}

/** 試す順の人。同じ人は 1 回だけ */
export function assigneeCandidates(people: readonly (string | null)[]): string[] {
  const byKey = new Map<string, string>();
  for (const name of people)
    if (name !== null && !byKey.has(loginKey(name))) byKey.set(loginKey(name), name);
  return [...byKey.values()];
}

export const noAssigneeComment = (): string =>
  [
    "<!-- routines-metrics:no-assignee -->",
    `担当者にできる人が見つからないので、\`${LABELS.working}\` を外し、\`${LABELS.human}\` を付けました。担当者のいないまま作業は進めません。`,
    "",
    `- この Issue の担当者（Assignees）を決めてから、\`${LABELS.human}\` を外してください。`,
    `- 会話で続けるなら、\`${LABELS.working}\` も付け直してください。`,
  ].join("\n");
