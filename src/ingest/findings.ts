import type { RecordStatement } from "../director/contract.ts";
import { repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import { findingsComment, type FindingsComment } from "./core/findings.ts";
import { prepareRecord } from "./forward.ts";

/**
 * コメントは前の記録も載せて書き直されるので、もうある行は入れない。1 文にまとめるのは、指摘の数だけ文を流さないため
 */
function findingsRecord(env: Env, comment: FindingsComment, receivedAt: number): RecordStatement {
  return {
    sql: `INSERT INTO local_findings
         (repository, pr, clone, kind, name, verdict, head, output, at, received_at)
       SELECT ?1, ?2, ?3, value ->> 'kind', value ->> 'name', value ->> 'verdict', value ->> 'head',
         value ->> 'output', value ->> 'at', ?5
       FROM json_each(?4)
       WHERE true
       ON CONFLICT DO NOTHING`,
    params: [
      repositoryOf(env),
      comment.pr,
      comment.clone,
      JSON.stringify(comment.findings),
      receivedAt,
    ],
  };
}

/**
 * push の前に手元で突き返された記録（PR のコメント）を、D1 の local_findings に写す。
 * isWriter: 書き手に書き込みの権限があるか（聞けなければ null）。author_association で分からない人だけ聞く。
 * 写せなくても受け口は落とさない（コメントには残っていて、次に書き直されたときに、長くて省かれた古い分のほかは送り直す）
 */
export async function keepFindings(
  env: Env,
  delivered: { event: string; payload: unknown; delivery: string; receivedAt: number },
  isWriter: (login: string) => Promise<boolean | null>,
): Promise<void> {
  const comment = findingsComment(delivered.event, delivered.payload);
  if (comment === null || comment.findings.length === 0) return;
  const { login, trusted } = comment;
  if (!trusted && (login === null || (await isWriter(login)) !== true)) {
    console.warn("書き込みの権限を確かめられない人の記録なので、写しません", delivered.delivery);
    return;
  }
  const statement = findingsRecord(env, comment, delivered.receivedAt);
  try {
    await prepareRecord(env.DB, statement).run();
  } catch (error) {
    console.error(
      "手元の指摘を D1 に書けないので、オーケストレーターの送り待ちに積みます",
      delivered.delivery,
      error,
    );
    try {
      await directorOf(env).defer([statement]);
    } catch (deferError) {
      console.error(
        "手元の指摘を D1 にもオーケストレーターにも残せませんでした",
        delivered.delivery,
        deferError,
      );
    }
  }
}
