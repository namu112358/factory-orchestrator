import { authorToAsk, proposalRecord } from "../ingest/core/proposal-record.ts";
import type { ProposalCheckRequest } from "../ingest/core/proposal-request.ts";
import { proposalNow } from "../ingest/core/proposals.ts";
import { prepareRecord } from "../ingest/forward.ts";
import { repositoryOf } from "../repository/repository.ts";
import { Unanswered } from "./app-github.ts";
import type { Deps } from "./deps.ts";
import { type GithubAsk, githubAsk } from "./github-ask.ts";
import { settleWrite } from "./issue-write.ts";
import { canWrite } from "./review-threads-read.ts";

/**
 * 方針の案のコメントを読み直し、D1 の写しを今の中身に合わせる受け手（積むのは受け口。src/ingest/proposals.ts）。
 * 書き込みの権限を聞けなければ受け直す。GitHub には書かないので、影でも写す
 */
export async function handleProposalCheck(
  message: Message<unknown>,
  request: ProposalCheckRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  const about = { issue: request.issue, comment: request.comment };
  await settleWrite(message, { name: "方針の案の写しを合わせる", about }, async () => {
    try {
      const reason = await align(env, request, await githubAsk(env, d, message.attempts), d);
      return { verdict: { kind: "ok" }, reason };
    } catch (error) {
      if (error instanceof Unanswered) return { verdict: error.verdict, reason: "unanswered" };
      throw error;
    }
  });
}

async function align(
  env: Env,
  { issue, comment }: ProposalCheckRequest,
  ask: GithubAsk,
  d: Deps,
): Promise<string> {
  const body = await ask(
    "GET /repos/{owner}/{repo}/issues/comments/{comment_id}",
    { comment_id: comment },
    [404],
  );
  const change = body === null ? null : proposalNow(issue, body);
  // 消えたコメントは、消えた出来事が当てる
  if (change === null) return body === null ? "gone" : "unreadable";
  const author = authorToAsk(change);
  const verified = author === null ? change.marked && change.trusted : await canWrite(env, author);
  const given = { repository: repositoryOf(env), verified, receivedAt: d.now() };
  await prepareRecord(env.DB, proposalRecord(change, given)).run();
  return verified ? "aligned" : "unverified";
}
