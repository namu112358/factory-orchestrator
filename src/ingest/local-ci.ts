import type { RecordStatement } from "../director/contract.ts";
import { repositoryOf } from "../repository/repository.ts";
import { localCiComment, type LocalCiComment } from "./core/local-ci.ts";
import { mayKeep } from "./findings.ts";
import { keepAside } from "./forward.ts";

/** 1 回の 1 検査を 1 行にする。コメントは前の回も載せて書き直され、別の PR からも届くので、もうある行は入れない */
function checksRecord(
  env: Env,
  { pr, clone, runs }: LocalCiComment,
  receivedAt: number,
): RecordStatement {
  return {
    sql: `INSERT INTO local_ci_checks
         (repository, head, check_id, at, clone, pr, base, complete,
          verdict, reasons, duration_ms, tools, jobs, received_at)
       SELECT ?1, run.value ->> 'head', one.value ->> 'id', run.value ->> 'at', ?3, ?2,
         run.value ->> 'base', run.value ->> 'complete', one.value ->> 'verdict',
         one.value -> 'reasons', one.value ->> 'ms', one.value -> 'tools', one.value -> 'jobs', ?5
       FROM json_each(?4) AS run, json_each(run.value, '$.checks') AS one
       WHERE true
       ON CONFLICT DO NOTHING`,
    params: [repositoryOf(env), pr, clone, JSON.stringify(runs), receivedAt],
  };
}

/** Local CI の記録（PR のコメント）を、D1 の local_ci_checks に写す。isWriter と、写せないときの扱いは keepFindings と同じ */
export async function keepLocalCi(
  env: Env,
  delivered: { event: string; payload: unknown; delivery: string; receivedAt: number },
  isWriter: (login: string) => Promise<boolean | null>,
): Promise<void> {
  const comment = localCiComment(delivered.event, delivered.payload);
  if (comment === null) return;
  const { receivedAt, delivery } = delivered;
  if (!(await mayKeep(comment, isWriter, delivery))) return;
  if (comment.dropped > 0)
    console.warn("形の合わない手元の CI の記録を捨てました（回の数）", comment.dropped, delivery);
  if (comment.runs.length === 0) return;
  await keepAside(env, checksRecord(env, comment, receivedAt), "手元の CI の記録", delivery);
}
