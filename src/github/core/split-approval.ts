import { record } from "../../flow/core/schema.ts";
import { approvedPlan, type SplitRequest } from "../../flow/core/split.ts";
import { id, nested, orNull, read, text } from "./schema.ts";

const commentEvent = record({
  action: text,
  issue: nested({ number: id, pull_request: orNull(record({})) }),
  comment: nested({ body: text, user: nested({ login: text, type: text }) }),
});

/** 分割の案を認めるコメント（新しく書いたものだけ）なら、写しのキューに積む頼み */
export function splitRequestOf(event: string, payload: unknown): SplitRequest | null {
  if (event !== "issue_comment") return null;
  const p = read(commentEvent, payload);
  if (p === null || p.action !== "created" || p.issue.pull_request !== null) return null;
  const { body, user } = p.comment;
  const plan = user.type === "Bot" ? null : approvedPlan(body ?? "");
  if (plan === null || p.issue.number === null || !user.login) return null;
  return { kind: "split-issue", issue: p.issue.number, plan, login: user.login.toLowerCase() };
}
