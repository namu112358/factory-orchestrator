/**
 * 分割の案を認める頼み（docs/design/console.md の「分割の案を認める」）。認めてよい人かは、本体の Worker が GitHub に聞く
 * （src/dispatch/split-approval.ts）
 */

import { askWorker } from "./ask-worker.ts";
import { answerOf, parseSplitAsk, type SplitAsk } from "./core/split-approval.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";

/** だれがいつ認めたかの記録を兼ねるので、行は消さない */
async function place(env: PortsEnv, who: Session, asked: SplitAsk, now: number): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO split_approvals (id, repository, issue, plan_id, login, result, created_at)
     VALUES (?, ?, ?, ?, ?, 'queued', ?)`,
  )
    .bind(id, asked.repository.toLowerCase(), asked.issue, asked.plan, who.login.toLowerCase(), now)
    .run();
  return id;
}

export async function approveSplit(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number; fetch: typeof fetch },
): Promise<ApiAnswer> {
  const asked = parseSplitAsk(given.body);
  if (asked === null) return refuse(400, "認める案の形が合いません");
  return await whenReady(async () => {
    const id = await askWorker(env, who, account, {
      repository: asked.repository,
      path: "split",
      place: () => place(env, who, asked, given.now),
      fetch: given.fetch,
    });
    if (typeof id !== "string") return id;
    const row = await env.DB.prepare("SELECT result FROM split_approvals WHERE id = ?")
      .bind(id)
      .first<{ result: string }>();
    const answer = answerOf(row?.result ?? "");
    return "error" in answer
      ? refuse(answer.status, answer.error)
      : { status: 200, body: { stage: answer.stage } };
  });
}
