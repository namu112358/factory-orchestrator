/**
 * bot が作った PR の担当者とレビュアー。担当者は、回の持ち主（runOwner。人と進めるセッションの PR では push した人）を足すだけで、
 * 人が付けた担当者は外さない。
 * レビューは、危険度の高い Issue の PR と、本文の区分か、変えさせないファイル（PROTECTED_PATHS）で人の Approve を待つ PR だけ、
 * 回の持ち主に頼む（人の Approve を待つことに、誰も気付かないまま止まらないように。CODEOWNERS に当たる PR は、Ready のときに GitHub が
 * Code Owners に頼む）。変えさせないファイルは差分と設定を読まないと分からず、Ready の後の push でも当たるので、Ready のときでなく
 * チェック merge-approval の判定（approval-check.ts）から頼む。
 * GitHub は PR の作者その人にはレビューを頼ませない（422）ので、作者と同じなら頼まない。
 */
import * as v from "valibot";

import { approvalReason, type ApprovalMode } from "../../flow/core/change-class.ts";
import { listed, login as personLogin } from "../../flow/core/person.ts";
import { record } from "../../flow/core/schema.ts";
import { nested, present, read as readShape, rows, text } from "../../github/core/schema.ts";
import { GITHUB_SYNC_MAX_ATTEMPTS } from "./dispatch.ts";

/** PR の答え（`GET /repos/{owner}/{repo}/pulls/{n}`）のうち、人の欄 */
export type PullPeople = {
  author: string | null;
  assignees: readonly string[];
  requested: readonly string[];
  /** 本文の区分だけで、人の Approve を待つと分かる（区分を書かないリポジトリの PR は false） */
  guarded: boolean;
};

const person = nested({ login: text });

const peopleShape = record({
  user: person,
  body: text,
  assignees: rows(person),
  requested_reviewers: rows(person),
});

const logins = (list: readonly ({ login: string | null } | null)[]): string[] =>
  list.flatMap((p) => (p?.login ? [p.login] : []));

/** settings が壊れて止め方が分からない間に、全部の PR で持ち主に頼み始めないように、分からなければ狭いほうで見る */
const awaitsApproval = (body: string, mode: ApprovalMode = "hotl"): boolean =>
  body.includes("区分") && approvalReason(body, [], mode) !== undefined;

/** 読めなければ null（担当者もレビューも頼まない） */
export function pullPeople(body: unknown, mode: ApprovalMode | undefined): PullPeople | null {
  const r = readShape(peopleShape, body);
  if (r === null) return null;
  return {
    author: r.user.login,
    assignees: logins(r.assignees),
    requested: logins(r.requested_reviewers),
    guarded: awaitsApproval(r.body ?? "", mode),
  };
}

/** login は大文字と小文字を区別しない */
const same = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a.toLowerCase() === b.toLowerCase();

/**
 * レビューの頼み方。request: 頼む・requested: もう頼んである（Code Owners として頼まれたときも）・
 * skip: 頼めない（author: 持ち主が PR の作者・no-owner: 持ち主が分からない）
 */
export type ReviewStep =
  | { kind: "request"; login: string }
  | { kind: "requested"; login: string }
  | { kind: "skip"; reason: "author" | "no-owner" };

/** assign: 担当者に足す人（もう付いている・持ち主が分からなければ null）・review: レビューが要らなければ null */
type PeopleStep = { assign: string | null; review: ReviewStep | null };

/** 前の版で積んだ Ready の頼みには、どちらも無い */
export type PeopleRequest = { owner?: string | null | undefined; review?: boolean | undefined };

export function peopleStep(request: PeopleRequest, people: PullPeople): PeopleStep {
  const owner = request.owner ?? null;
  const assign = owner === null || listed(people.assignees, owner) ? null : owner;
  const review = request.review === true || people.guarded;
  return { assign, review: review ? reviewStep(owner, people) : null };
}

export function reviewStep(owner: string | null, people: PullPeople): ReviewStep {
  if (owner === null) return { kind: "skip", reason: "no-owner" };
  if (same(owner, people.author)) return { kind: "skip", reason: "author" };
  if (listed(people.requested, owner)) return { kind: "requested", login: owner };
  return { kind: "request", login: owner };
}

const reviewable = record({ state: v.literal("open"), draft: v.literal(false) });

/** PR の答えが、今レビューを頼んでよい（開いていて draft でない）と言っているか。draft は、Ready になったときの判定で頼む */
export const awaitingReview = (body: unknown): boolean => readShape(reviewable, body) !== null;

/** その PR にレビューを頼んだ記録（D1 の pull_people_writes の reviewer の行） */
export type ReviewRecord = { result: string; attempts: number };

const ASKED: ReadonlySet<string> = new Set(["written", "unchanged", "skipped"]);

/**
 * もう頼み直さないか。requested_reviewers は、レビューが 1 件出ると消えるので、それだけでは見分けられない。GitHub が断った依頼は、
 * やり直しても同じなので済んだとみなす。受け直しの上限の回であきらめた依頼は、障害か回数の上限（429・403）のせいで、待てば通りうるので、
 * また頼む
 */
export const reviewSettled = (records: readonly ReviewRecord[]): boolean =>
  records.some(
    ({ result, attempts }) =>
      ASKED.has(result) || (result === "gave-up" && attempts < GITHUB_SYNC_MAX_ATTEMPTS),
  );

const assigneesAnswer = record({ assignees: rows(person) });

/**
 * `POST /repos/{owner}/{repo}/issues/{n}/assignees` の答えに、足した人が入ったか。GitHub は、付けられない人（書き込みの権限が
 * 無いなど）を黙って外して 201 を返すので、答えで確かめる
 */
export function assigned(body: unknown, login: string): boolean {
  const r = readShape(assigneesAnswer, body);
  return r !== null && listed(logins(r.assignees), login);
}

/** `GET /repos/{owner}/{repo}/issues/{n}` の答えの、1 人めの担当者（bot は飛ばす。無ければ null） */
export const firstAssignee = (body: unknown): string | null =>
  logins(readShape(assigneesAnswer, body)?.assignees ?? []).find((l) => personLogin(l) !== null) ??
  null;

const activityRows = rows(record({ activity_type: text, actor: person }));

const PUSHES: ReadonlySet<string | null> = new Set(["push", "force_push", "branch_creation"]);

/**
 * `GET /repos/{owner}/{repo}/activity`（新しい順）の答えから、最後に push した人のログイン名。bot は飛ばす
 * （Mergify が、積んだ PR のブランチを rebase して push するため）。無ければ null
 */
export function lastPusher(body: unknown): string | null {
  for (const row of readShape(activityRows, body)?.filter(present) ?? []) {
    const name = PUSHES.has(row.activity_type) ? personLogin(row.actor.login) : null;
    if (name !== null) return name;
  }
  return null;
}
