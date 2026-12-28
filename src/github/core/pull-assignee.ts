import * as v from "valibot";

import { login } from "../../flow/core/person.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { ownPull } from "./github.ts";
import { isQueueHead } from "./queue-pulls.ts";
import { id, nested, present, pullShape, read, rows, text } from "./schema.ts";

/**
 * 担当者が空の PR に、担当者を入れる頼み。受け口（ingest）と毎時の突き合わせ（reconcile）が積み、写しの受け手（dispatch）が PR を引き直して
 * 書く。App が作る PR には作るときに入れるので、これは、人の名義や、ほかの bot が作った PR と、作るときに入れられなかった PR のため
 */
const PullAssigneeRequestSchema = record({ kind: v.literal("pull-assignee"), pr: positiveInt });

export type PullAssigneeRequest = v.InferOutput<typeof PullAssigneeRequestSchema>;

export const isPullAssigneeRequest = (x: unknown): x is PullAssigneeRequest =>
  v.is(PullAssigneeRequestSchema, x);

/** 作った側が、PR を作ってすぐ担当者を足す。先に別の人を入れて 2 人にしないように、これだけ待つ */
export const PULL_ASSIGNEE_DELAY_SECONDS = 60;

const peopleShape = record({
  body: text,
  /** 読めない担当者も 1 人と数える（いるかもしれない人に足さない） */
  assignees: rows(nested({ login: text })),
});

/** author: 作った人（bot なら null）。head: push した人を引くブランチ（fork なら null） */
export type Unassigned = { pr: number; author: string | null; head: string | null; body: string };

/** Webhook の pull_request か `GET /pulls/{n}` の答えが、担当者の要る姿なら、担当者を選ぶ材料。要らなければ null */
export function unassignedPull(json: unknown): Unassigned | null {
  const pull = read(pullShape, json);
  const people = read(peopleShape, json);
  if (pull === null || people === null || pull.number === null) return null;
  if (pull.state !== "open" || people.assignees.length > 0) return null;
  const own = ownPull(pull);
  if (own && isQueueHead(pull.user.login, pull.head.ref)) return null;
  return {
    pr: pull.number,
    author: login(pull.user.login),
    head: own ? pull.head.ref : null,
    body: people.body ?? "",
  };
}

const eventShape = record({ action: text, pull_request: v.unknown() });

/** 担当者を外した出来事では積まない（人が担当者を替える途中で書かない。空のまま残れば、毎時の突き合わせが拾う） */
export function pullAssigneeRequestOf(event: string, payload: unknown): PullAssigneeRequest | null {
  if (event !== "pull_request") return null;
  const p = read(eventShape, payload);
  if (p?.action !== "opened" && p?.action !== "reopened") return null;
  const found = unassignedPull(p.pull_request);
  return found === null ? null : { kind: "pull-assignee", pr: found.pr };
}

const rowShape = record({
  number: id,
  /** PR の行だけにある欄（値は問わない） */
  pull_request: v.unknown(),
  assignees: rows(nested({ login: text })),
});

/** 開いている Issue の一覧（PR も入る）の行から、頼みを作る。ブランチの名前は載っていないので、列の試しの PR は受け手が外す */
export const pullAssigneeRequests = (json: readonly unknown[]): PullAssigneeRequest[] =>
  v
    .parse(rows(rowShape), json)
    .filter(present)
    .flatMap((r) =>
      r.number !== null && r.assignees.length === 0
        ? [{ kind: "pull-assignee", pr: r.number }]
        : [],
    );
