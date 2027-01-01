/**
 * POST /split: 管理画面から認めた分割の案を、分ける頼みにして積む（docs/design/director.md の「大きい Issue の分割」）。
 * だれが、どの Issue の、どの案を認めたかは D1 の split_approvals から読み、要求からは受けない。結果も D1 に置く。
 * 子を作る直前の確かめは、`/split` のコメントと同じ受け手（split-issue.ts）がもう一度する
 */
import { isShadow } from "../director/contract.ts";
import {
  SPLIT_APPROVAL_START_MS,
  type SplitApprovalResult,
  type SplitRequest,
} from "../flow/core/split.ts";
import { fetchWriter } from "../github/writer.ts";
import { rejectJson } from "../ingest/rejection.ts";
import { repositoryOf } from "../repository/repository.ts";
import { askedId } from "./asked-id.ts";
import { defaultDeps, type Deps } from "./deps.ts";
import { CALL_TIMEOUT_MS } from "./github-call.ts";
import { SplitStore } from "./split-store.ts";

type Asked = Pick<SplitRequest, "issue" | "plan" | "login">;

/** 頼みは 1 度だけ受ける。知らない・もう受けた・古い・ほかのリポジトリの頼みは null */
const take = (env: Env, id: string, now: number): Promise<Asked | null> =>
  env.DB.prepare(
    `UPDATE split_approvals SET result = 'running'
     WHERE id = ? AND repository = ? AND result = 'queued' AND created_at > ?
     RETURNING issue, plan_id AS plan, login`,
  )
    .bind(id, repositoryOf(env).toLowerCase(), now - SPLIT_APPROVAL_START_MS)
    .first<Asked>();

/** 認めた人のせいで積まない理由。無ければ null */
async function unauthorized(env: Env, { login }: Asked, d: Deps) {
  const options = { timeoutMs: CALL_TIMEOUT_MS };
  const writer = await fetchWriter(env, login, d.fetch as typeof fetch, options);
  if (writer === null) return "permission-unknown";
  return writer ? null : "no-permission";
}

/** 案のせいで積まない理由。無ければ null（途中で止まった案も積む。作っている途中なら受け手が待つので、子は重ならない） */
async function settled(env: Env, { issue, plan }: Asked) {
  const row = await new SplitStore(env, issue).latest();
  if (row?.plan_id !== plan) return "stale";
  return row.finished_at === null ? null : "finished";
}

async function request(env: Env, asked: Asked, d: Deps): Promise<SplitApprovalResult> {
  if (isShadow(env.DIRECTOR_MODE)) return "not-live";
  const refused = (await unauthorized(env, asked, d)) ?? (await settled(env, asked));
  if (refused !== null) return refused;
  const body: SplitRequest = { kind: "split-issue", ...asked, via: "console" };
  await env.GITHUB_SYNC_QUEUE.sendBatch([{ body }]);
  return "requested";
}

export async function handleSplitApproval(
  given: Request,
  env: Env,
  d: Deps = defaultDeps(),
): Promise<Response> {
  const id = await askedId(given);
  if (id instanceof Response) return id;
  const asked = await take(env, id, d.now());
  if (asked === null) return rejectJson("見つかりません", 404, "not-found");
  const result = await request(env, asked, d).catch((error: unknown) => {
    console.error("管理画面から認めた分割を頼めませんでした", asked.issue, error);
    return "failed" as const;
  });
  await env.DB.prepare("UPDATE split_approvals SET result = ? WHERE id = ?").bind(result, id).run();
  return Response.json({ finished: true });
}
