import type { RecordStatement } from "../director/contract.ts";
import { repositoryOf } from "../repository/repository.ts";
import { findingsComment, type FindingsComment } from "./core/findings.ts";
import type { RecordComment } from "./core/record-comment.ts";
import { keepAside } from "./forward.ts";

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

function timesRecord(env: Env, comment: FindingsComment, receivedAt: number): RecordStatement {
  return {
    sql: `INSERT INTO local_checks
         (repository, pr, clone, name, verdict, head, duration_ms, at, received_at)
       SELECT ?1, ?2, ?3, value ->> 'name', value ->> 'verdict', value ->> 'head',
         value ->> 'durationMs', value ->> 'at', ?5
       FROM json_each(?4)
       WHERE true
       ON CONFLICT DO NOTHING`,
    params: [
      repositoryOf(env),
      comment.pr,
      comment.clone,
      JSON.stringify(comment.times),
      receivedAt,
    ],
  };
}

/** 同じ ID は、どの PR から何度届いても 1 行にする（ID で otel_events と結ぶので、重なると時間と費用が二重になる） */
function activitiesRecord(env: Env, comment: FindingsComment, receivedAt: number): RecordStatement {
  return {
    sql: `INSERT INTO local_activities (repository, pr, clone, kind, id, word, received_at)
       SELECT ?1, ?2, ?3, value ->> 'kind', value ->> 'id', value ->> 'word', ?5
       FROM json_each(?4)
       WHERE true
       ON CONFLICT DO NOTHING`,
    params: [
      repositoryOf(env),
      comment.pr,
      comment.clone,
      JSON.stringify(comment.activities),
      receivedAt,
    ],
  };
}

/**
 * 記録のコメントの書き手に、書き込みの権限があるか（公開のリポジトリでは、誰でも同じ形のコメントを書ける）。
 * isWriter: 書き込みの権限があるか（聞けなければ null）。author_association で分からない人だけ聞く
 */
export async function mayKeep(
  { login, trusted }: Pick<RecordComment, "login" | "trusted">,
  isWriter: (login: string) => Promise<boolean | null>,
  delivery: string,
): Promise<boolean> {
  if (trusted || (login !== null && (await isWriter(login)) === true)) return true;
  console.warn("書き込みの権限を確かめられない人の記録なので、写しません", delivery);
  return false;
}

/**
 * push の前に手元で突き返された記録（PR のコメント）を、D1 の local_findings に、検査にかかった時間を local_checks に、
 * サブエージェントの役とコマンドの種類を local_activities に写す。
 * 写せなくても受け口は落とさない（コメントには残っていて、次に書き直されたときに、長くて省かれた古い分のほかは送り直す）
 */
export async function keepFindings(
  env: Env,
  delivered: { event: string; payload: unknown; delivery: string; receivedAt: number },
  isWriter: (login: string) => Promise<boolean | null>,
): Promise<void> {
  const comment = findingsComment(delivered.event, delivered.payload);
  if (comment === null) return;
  const kept = [
    { rows: comment.findings, record: findingsRecord, what: "手元の指摘" },
    { rows: comment.times, record: timesRecord, what: "手元の検査の時間" },
    { rows: comment.activities, record: activitiesRecord, what: "手元の役とコマンドの種類" },
  ].filter(({ rows }) => rows.length > 0);
  if (kept.length === 0) return;
  const { receivedAt, delivery } = delivered;
  if (!(await mayKeep(comment, isWriter, delivery))) return;
  for (const { record, what } of kept) {
    await keepAside(env, record(env, comment, receivedAt), what, delivery);
  }
}
