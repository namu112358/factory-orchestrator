import type { ProposalChange } from "./proposals.ts";

/** 書いた人に書き込みの権限があるかを、GitHub に聞く相手。聞かなくてよければ（印が無い・もう分かっている）null */
export const authorToAsk = ({ marked, trusted, login }: ProposalChange): string | null =>
  marked && !trusted ? login : null;

type Given = { repository: string; verified: boolean; receivedAt: number };

/**
 * Webhook は届く順が入れ替わるので、古い中身と、消えた後に届いた中身では上書きしない。GitHub の時刻は秒までなので、同じ時刻なら
 * 編集だけを後のものと読む（作成は、いつもいちばん古い。同じ秒の編集どうしは、読み直し（proposal-request.ts）が今の中身に合わせる）。
 * 削除は、時刻が最後の編集のままなので、比べずに当てる。
 * verified でなければ行を足さず、もうある行の文だけを消す（今の文と違う案を、待っている案として残さない）
 */
export function proposalRecord(
  change: ProposalChange,
  { repository, verified, receivedAt }: Given,
): { sql: string; params: (string | number | null)[] } {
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
      repository,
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
