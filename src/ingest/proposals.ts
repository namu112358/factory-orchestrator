import { repositoryOf } from "../repository/repository.ts";
import { authorToAsk, proposalRecord } from "./core/proposal-record.ts";
import {
  PROPOSAL_CHECK_DELAY_SECONDS,
  proposalCheckRequestOf,
  type ProposalCheckRequest,
} from "./core/proposal-request.ts";
import { type ProposalChange, proposalChange } from "./core/proposals.ts";
import { keepAside } from "./forward.ts";

type IsWriter = (login: string) => Promise<boolean | null>;

/** 案の印があり、書いた人に書き込みの権限があると確かめられたか。聞けなければ null */
async function verify(change: ProposalChange, isWriter: IsWriter): Promise<boolean | null> {
  const author = authorToAsk(change);
  return author === null ? change.marked && change.trusted : await isWriter(author);
}

/** 積めなくても受け口は落とさない（コメントを編集し直せば、また積む） */
async function askCheck(
  env: Env,
  request: ProposalCheckRequest | null,
  delivery: string,
): Promise<void> {
  if (request === null) return;
  try {
    await env.GITHUB_SYNC_QUEUE.sendBatch([
      { body: request, delaySeconds: PROPOSAL_CHECK_DELAY_SECONDS },
    ]);
  } catch (error) {
    console.error("方針の案の読み直しを積めませんでした", delivery, request, error);
  }
}

/**
 * 方針の案（Issue のコメント）を D1 の policy_proposals に写す（docs/design/console.md の「方針の案」）。
 * isWriter は keepFindings と同じ。写せなくても受け口は落とさない。出来事だけで決められない分は、読み直しを頼む
 * （受け手は src/dispatch/proposal-check.ts）
 */
export async function keepProposal(
  env: Env,
  delivered: { event: string; payload: unknown; delivery: string; receivedAt: number },
  isWriter: IsWriter,
): Promise<void> {
  const change = proposalChange(delivered.event, delivered.payload);
  if (change === null) return;
  const { receivedAt, delivery } = delivered;
  const writer = await verify(change, isWriter);
  const verified = writer === true;
  if (change.marked && !verified) {
    console.warn("書き込みの権限を確かめられない人の方針の案なので、写しません", delivery);
  }
  const record = proposalRecord(change, { repository: repositoryOf(env), verified, receivedAt });
  await keepAside(env, record, "方針の案", delivery);
  await askCheck(env, proposalCheckRequestOf(change, writer), delivery);
}
