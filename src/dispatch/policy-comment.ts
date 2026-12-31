/**
 * POST /policy: 管理画面で承認した方針を、App の名前で Issue にコメントする（docs/design/console.md の「方針の案」）。
 * どの承認かは ID だけを受け、書く中身は D1 の policy_approvals から読む。書けたかも D1 に残す
 */
import { isShadow } from "../director/contract.ts";
import { allPages } from "../github/pull-verdict.ts";
import { rejectJson } from "../ingest/rejection.ts";
import { repositoryOf } from "../repository/repository.ts";
import { appGithub, Unanswered } from "./app-github.ts";
import { askedId } from "./asked-id.ts";
import {
  type PolicyApproval,
  policyComment,
  writtenBefore,
  writtenId,
} from "./core/policy-comment.ts";
import { defaultDeps, type Deps } from "./deps.ts";

const COMMENTS = "/repos/{owner}/{repo}/issues/{issue_number}/comments";

/** 書いている受け手の印の長さ。重なった知らせが 2 つ書かず、答えを失ったコメントが GitHub の一覧に出るのも待てる長さ */
const LEASE_MS = 5 * 60_000;
/** GitHub の時刻は秒までで、時計もずれうるので、承認の少し前から探す */
const BEFORE_MS = 60_000;

/** 有効で、まだ書いていない承認を 1 つの受け手だけが取る。無いか、別の受け手が書いていれば null */
const take = (env: Env, id: string, now: number): Promise<PolicyApproval | null> =>
  env.DB.prepare(
    `UPDATE policy_approvals SET comment_until = ?1
     WHERE id = ?2 AND repository = ?3 AND comment_id IS NULL
       AND revoked_at IS NULL AND expires_at > ?4
       AND (comment_until IS NULL OR comment_until <= ?4)
     RETURNING id, issue, text, approved_by, approved_at, expires_at`,
  )
    .bind(now + LEASE_MS, id, repositoryOf(env).toLowerCase(), now)
    .first<PolicyApproval>();

const release = (env: Env, id: string) =>
  env.DB.prepare("UPDATE policy_approvals SET comment_until = NULL WHERE id = ?").bind(id).run();

type Ask = (method: "GET" | "POST", params: object) => Promise<unknown>;

async function issueAsk(env: Env, d: Deps, issue: number): Promise<{ ask: Ask; appId?: string }> {
  const { ask, appId } = await appGithub(env, 1, d, "issue");
  return {
    ...(appId === undefined ? {} : { appId }),
    ask: async (method, params) => {
      const answer = await ask(`${method} ${COMMENTS}`, { issue_number: issue, ...params });
      if (answer.verdict.kind !== "ok") throw new Unanswered(answer.verdict);
      return answer.body;
    },
  };
}

/** 前に書いたコメントを探す。書く前の失敗なので、印を外して、すぐにやり直せるようにする */
async function look(env: Env, d: Deps, approval: PolicyApproval) {
  try {
    const { ask, appId } = await issueAsk(env, d, approval.issue);
    const since = new Date(approval.approved_at - BEFORE_MS).toISOString();
    const comments = await allPages(
      async (query) => (await ask("GET", { ...query, since })) as unknown[],
    );
    return { ask, before: writtenBefore(comments, appId, approval.id) };
  } catch (error) {
    await release(env, approval.id);
    throw error;
  }
}

async function write(env: Env, d: Deps, approval: PolicyApproval): Promise<void> {
  const { ask, before } = await look(env, d, approval);
  const comment = before ?? writtenId(await ask("POST", { body: policyComment(approval) }));
  // 番号を読めなければ印を残し、切れた後のやり直しに、一覧から見つけさせる
  if (comment === null) throw new Error("書いたコメントの番号を読めません");
  await env.DB.prepare(
    "UPDATE policy_approvals SET comment_id = ?, comment_until = NULL WHERE id = ?",
  )
    .bind(comment, approval.id)
    .run();
}

export async function handlePolicyComment(
  request: Request,
  env: Env,
  d: Deps = defaultDeps(),
): Promise<Response> {
  const id = await askedId(request);
  if (id instanceof Response) return id;
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、承認した方針をコメントしません", id);
    return Response.json({ finished: true });
  }
  const approval = await take(env, id, d.now());
  if (approval === null) return rejectJson("見つかりません", 404, "not-found");
  try {
    await write(env, d, approval);
  } catch (error) {
    console.error("承認した方針を Issue にコメントできませんでした", approval.issue, error);
  }
  return Response.json({ finished: true });
}
