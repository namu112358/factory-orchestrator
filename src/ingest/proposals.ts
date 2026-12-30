import type { RecordStatement } from "../director/contract.ts";
import { repositoryOf } from "../repository/repository.ts";
import { type ProposalChange, proposalChange } from "./core/proposals.ts";
import { keepAside } from "./forward.ts";

/**
 * Webhook は届く順が入れ替わるので、古い中身と、消えた後に届いた中身では上書きしない。GitHub の時刻は秒までなので、同じ時刻なら
 * 編集だけを後のものと読む（作成は、いつもいちばん古い）。削除は、時刻が最後の編集のままなので、比べずに当てる。
 * verified でなければ行を足さず、もうある行の文だけを消す（今の文と違う案を、待っている案として残さない）
 */
function proposalRecord(
  env: Env,
  change: ProposalChange,
  { verified, receivedAt }: { verified: boolean; receivedAt: number },
): RecordStatement {
  return {
    sql: `INSERT INTO policy_proposals
         (repository, comment_id, issue, text, author, updated_at, deleted_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
       WHERE ?8 = 1
         OR EXISTS (SELECT 1 FROM policy_proposals WHERE repository = ?1 AND comment_id = ?2)
       ON CONFLICT (repository, comment_id) DO UPDATE SET
         text = excluded.text, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
       WHERE policy_proposals.deleted_at IS NULL
         AND (excluded.deleted_at IS NOT NULL
           OR excluded.updated_at > policy_proposals.updated_at
           OR (excluded.updated_at = policy_proposals.updated_at AND ?9 = 'edited'))`,
    params: [
      repositoryOf(env),
      change.commentId,
      change.issue,
      verified ? change.text : null,
      change.login,
      change.updatedAt,
      change.action === "deleted" ? receivedAt : null,
      verified ? 1 : 0,
      change.action,
    ],
  };
}

type IsWriter = (login: string) => Promise<boolean | null>;

/** 案の印があり、書いた人に書き込みの権限があると確かめられたか。印の無いコメントの人については聞かない */
async function verify(change: ProposalChange, isWriter: IsWriter): Promise<boolean> {
  if (!change.marked) return false;
  if (change.trusted) return true;
  return change.login !== null && (await isWriter(change.login)) === true;
}

/**
 * 方針の案（Issue のコメント）を D1 の policy_proposals に写す（docs/design/console.md の「方針の案」）。
 * isWriter は keepFindings と同じ。写せなくても受け口は落とさない
 */
export async function keepProposal(
  env: Env,
  delivered: { event: string; payload: unknown; delivery: string; receivedAt: number },
  isWriter: IsWriter,
): Promise<void> {
  const change = proposalChange(delivered.event, delivered.payload);
  if (change === null) return;
  const verified = await verify(change, isWriter);
  if (change.marked && !verified) {
    console.warn(
      "書き込みの権限を確かめられない人の方針の案なので、写しません",
      delivered.delivery,
    );
  }
  const { receivedAt, delivery } = delivered;
  await keepAside(env, proposalRecord(env, change, { verified, receivedAt }), "方針の案", delivery);
}
