import * as v from "valibot";

import { login } from "../../flow/core/person.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import {
  id,
  isoTime,
  nested,
  pageRows,
  present,
  read,
  rows,
  text,
} from "../../github/core/schema.ts";

const issueShape = record({
  number: positiveInt,
  id: positiveInt,
  state: text,
  body: text,
  created_at: isoTime,
  repository_url: text,
  user: nested({ login: text }),
  labels: rows(nested({ name: text })),
  assignees: rows(nested({ login: text })),
});

/** 分割の受け手が GitHub の答えから読む Issue。担当者は、bot なら null。番号か id が読めなければ null */
export function splitIssueOf(json: unknown) {
  const issue = read(issueShape, json);
  if (issue === null) return null;
  const labels = issue.labels.filter(present).flatMap((l) => (l.name === null ? [] : [l.name]));
  const assignees = issue.assignees.map((a) => login(a?.login));
  return { ...issue, labels, assignees, author: issue.user.login };
}

/**
 * 作った後に答えを失った子（本文の 1 行めの印と、作ったアカウントで見分ける。印は案のコメントから誰でも写せるので、印だけでは
 * 子にしない）
 */
export function lostChild(
  json: unknown,
  marker: string,
  author: string,
): { number: number; id: number } | null {
  const found = pageRows(json)
    .map(splitIssueOf)
    .find((issue) => issue?.author === author && issue.body?.startsWith(marker));
  return found ? { number: found.number, id: found.id } : null;
}

/** 新しい順の一覧の次のページにも、since より後に作った Issue がありうるか */
export function mayHaveNewer(json: unknown, since: number, perPage: number): boolean {
  const page = pageRows(json);
  const oldest = splitIssueOf(page.at(-1))?.created_at ?? null;
  return page.length >= perPage && oldest !== null && oldest >= since;
}

/** 親が別のリポジトリの Issue か（読めなければ、同じリポジトリと見る） */
export const isElsewhere = (repositoryUrl: string | null, repository: string): boolean =>
  repositoryUrl !== null &&
  !repositoryUrl.toLowerCase().endsWith(`/repos/${repository.toLowerCase()}`);

/** 一覧の答え（sub-issue・前提）に、その id の Issue があるか */
export const listsIssue = (json: unknown, issueId: number): boolean =>
  v.parse(rows(nested({ id })), json).some((row) => row?.id === issueId);

const commentShape = record({ id: positiveInt, body: text, user: nested({ login: text }) });

export function writtenComment(json: unknown): { id: number; author: string | null } | null {
  const comment = read(commentShape, json);
  return comment === null ? null : { id: comment.id, author: comment.user.login };
}

/** 書いた後に答えを失ったコメント。印は誰でも写せるので、書いたアカウントも照らす */
export function lostComment(
  json: unknown,
  marker: string,
  author: string,
): { id: number; body: string } | null {
  const found = pageRows(json)
    .map((row) => read(commentShape, row))
    .find((comment) => comment?.user.login === author && comment.body?.startsWith(marker));
  return found ? { id: found.id, body: found.body ?? "" } : null;
}
