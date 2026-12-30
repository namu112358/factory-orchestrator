/**
 * POST /resume: 休みの Claude のアカウントを、管理画面から再開する（docs/design/console.md の「休みのアカウントを再開する」）。
 * だれの何を再開するかは、管理画面の Worker が D1 に置いた頼みから読み、要求からは受けない。結果も D1 に置く
 */
import { RESUME_START_MS, type ResumeResult } from "../flow/core/account-resume.ts";
import { rejectJson } from "../ingest/rejection.ts";
import { repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import { askedId } from "./asked-id.ts";
import { defaultDeps, type Deps } from "./deps.ts";

type Asked = { owner: string; account: string };

/** 頼みは 1 度だけ受ける。知らない・もう受けた・古い・ほかのリポジトリの頼みは null */
const take = (env: Env, id: string, now: number): Promise<Asked | null> =>
  env.DB.prepare(
    `UPDATE account_resumes SET result = 'running'
     WHERE id = ? AND repository = ? AND result = 'queued' AND created_at > ?
     RETURNING owner, account`,
  )
    .bind(id, repositoryOf(env).toLowerCase(), now - RESUME_START_MS)
    .first<Asked>();

async function resume(env: Env, { owner, account }: Asked): Promise<ResumeResult> {
  try {
    return await directorOf(env).resumeAccount(owner, account);
  } catch (error) {
    console.error("休みのアカウントを再開できませんでした", error);
    return "failed";
  }
}

export async function handleAccountResume(
  request: Request,
  env: Env,
  { now }: Pick<Deps, "now"> = defaultDeps(),
): Promise<Response> {
  const id = await askedId(request);
  if (id instanceof Response) return id;
  const asked = await take(env, id, now());
  if (asked === null) return rejectJson("見つかりません", 404, "not-found");
  const result = await resume(env, asked);
  await env.DB.prepare("UPDATE account_resumes SET result = ? WHERE id = ?").bind(result, id).run();
  return Response.json({ finished: true });
}
