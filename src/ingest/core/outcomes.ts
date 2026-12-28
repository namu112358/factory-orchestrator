import { REVIEW_WRITERS } from "../../flow/core/rules.ts";
import { record } from "../../flow/core/schema.ts";
import { ownPull, payloadRepository } from "../../github/core/github.ts";
import { proseLines } from "../../github/core/prose.ts";
import { id, isoTime, nested, read, readEvent, text } from "../../github/core/schema.ts";
import type { Naming } from "../../repository/core/naming.ts";

/** 元の PR の指し方。sha は、元の PR のマージの commit */
type OutcomeTarget =
  | { kind: "reverted" | "caused-fix"; pr: number }
  | { kind: "reverted"; sha: string };

export type Outcomes = {
  source: { kind: "pull" | "issue"; number: number };
  at: number;
  targets: OutcomeTarget[];
};

const CAUSE = /^原因[:：]\s*#(\d{1,9})$/u;
/** GitHub の Revert のボタンが書く形 */
const REVERTS = /^Reverts (?:([\w.-]+\/[\w.-]+))?#(\d{1,9})$/u;
/** `git revert` が書く形。マージの commit を戻すと、後ろに「, reversing changes made to …」が続く */
const REVERTS_COMMIT = /^This reverts commit ([0-9a-f]{40})\b/u;

function targetOf(line: string, repository: string | null): OutcomeTarget | null {
  const cause = CAUSE.exec(line)?.[1];
  if (cause !== undefined) return { kind: "caused-fix", pr: Number(cause) };
  const sha = REVERTS_COMMIT.exec(line)?.[1];
  if (sha !== undefined) return { kind: "reverted", sha };
  const [, where, pr] = REVERTS.exec(line) ?? [];
  if (pr === undefined) return null;
  const elsewhere = where !== undefined && where.toLowerCase() !== repository?.toLowerCase();
  return elsewhere ? null : { kind: "reverted", pr: Number(pr) };
}

const bodyShape = record({
  pull_request: nested({ body: text }),
  issue: nested({
    number: id,
    body: text,
    created_at: isoTime,
    state_reason: text,
    author_association: text,
  }),
});

type Source = Omit<Outcomes, "targets"> & { body: string };

/** 土台に入った PR。fork の PR は、本文を外の人が書けるので読まない */
function mergedPull(payload: unknown, naming: Naming): Source | null {
  const pull = readEvent(payload).pull_request;
  if (pull.merged !== true || pull.base.ref !== naming.baseBranch || !ownPull(pull)) return null;
  const { number, created_at: at } = pull;
  const body = read(bodyShape, payload)?.pull_request.body ?? null;
  if (number === null || body === null || at === null) return null;
  return { source: { kind: "pull", number }, at, body };
}

/** 済んだ Issue。公開のリポジトリでは誰でも Issue を書けるので、書き込みの権限のある人が書いたものだけ */
function completedIssue(payload: unknown): Source | null {
  const issue = read(bodyShape, payload)?.issue;
  if (issue?.state_reason !== "completed") return null;
  if (!REVIEW_WRITERS.includes(issue.author_association ?? "")) return null;
  const { number, body, created_at: at } = issue;
  if (number === null || body === null || at === null) return null;
  return { source: { kind: "issue", number }, at, body };
}

function sourceOf(event: string, payload: unknown, naming: Naming): Source | null {
  if (event === "pull_request") return mergedPull(payload, naming);
  return event === "issues" ? completedIssue(payload) : null;
}

/**
 * マージされた PR・済んだ Issue の本文が、元の PR を「戻した」「原因」として指しているもの。
 * 終わったときの本文だけを読む（書きかけの見立てを残さない）。Issue は戻さないので、原因だけを読む
 */
export function outcomesOf(event: string, payload: unknown, naming: Naming): Outcomes | null {
  if (readEvent(payload).action !== "closed") return null;
  const from = sourceOf(event, payload, naming);
  if (from === null) return null;
  const { body, ...source } = from;
  const repository = payloadRepository(payload);
  // 引用・字下げの参照は、行の頭の形が合わないので読まない
  const targets = proseLines(body)
    .map((line) => targetOf(line, repository))
    .filter((target) => target !== null)
    .filter((target) => source.source.kind === "pull" || target.kind === "caused-fix");
  return targets.length === 0 ? null : { ...source, targets };
}
