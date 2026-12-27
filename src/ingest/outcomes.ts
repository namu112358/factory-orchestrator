import type { RecordStatement } from "../director/contract.ts";
import { namingOf } from "../repository/naming.ts";
import { repositoryOf } from "../repository/repository.ts";
import { type Outcomes, outcomesOf } from "./core/outcomes.ts";
import { keepAside } from "./forward.ts";

/** 元の PR が、マージされたものとして D1 にあるときだけ入れる（書き損じの番号・Issue の番号を結ばない） */
function outcomesRecord(env: Env, found: Outcomes, receivedAt: number): RecordStatement {
  return {
    sql: `INSERT INTO pull_outcomes (repository, pr, kind, source_kind, source, at, received_at)
       SELECT p.repository, p.pr, t.value ->> 'kind', ?2, ?3, ?4, ?6
       FROM json_each(?5) AS t
       JOIN pull_requests AS p ON p.repository = ?1
         AND (p.pr = t.value ->> 'pr' OR p.merge_sha = t.value ->> 'sha')
       WHERE p.merged_at IS NOT NULL AND NOT (?2 = 'pull' AND p.pr = ?3)
       ON CONFLICT DO NOTHING`,
    params: [
      repositoryOf(env),
      found.source.kind,
      found.source.number,
      found.at,
      JSON.stringify(found.targets),
      receivedAt,
    ],
  };
}

/** マージされた PR の、その後（戻された・直しを生んだ）を D1 の pull_outcomes に残す。残せなくても受け口は落とさない */
export async function keepOutcomes(
  env: Env,
  delivered: { event: string; payload: unknown; delivery: string; receivedAt: number },
): Promise<void> {
  const found = outcomesOf(delivered.event, delivered.payload, namingOf(env));
  if (found === null) return;
  const statement = outcomesRecord(env, found, delivered.receivedAt);
  await keepAside(env, statement, "PR のその後", delivered.delivery);
}
