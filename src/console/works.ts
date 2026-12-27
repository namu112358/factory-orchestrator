import sessionWorks from "../../queries/session-works.sql?raw";
import { workOfPull } from "../dispatch/core/session-work.ts";
import { isWorkKind } from "../dispatch/core/work-kinds.ts";
import type { WorkCost } from "./core/works.ts";
import { MINE, mineOf } from "./ledger.ts";
import type { PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";

type Row = Omit<WorkCost, "kind"> & { kind: string | null };

/** 人と進めるセッションの、作業ごと・日ごとの費用 */
export async function readWorks(
  env: PortsEnv,
  who: Session,
  account: string,
  since: number,
): Promise<WorkCost[]> {
  const { results } = await env.DB.prepare(
    `SELECT w.repository, w.kind, w.title, w.pr, w.at, w.cost FROM (${sessionWorks}) AS w
     WHERE lower(w.repository) IN (SELECT lower(r.repository) FROM repositories r WHERE ${MINE})
     ORDER BY w.at, w.title`,
  )
    .bind(...mineOf(who, account), since)
    .all<Row>();
  return results.map(({ kind, title, ...row }) =>
    kind === null
      ? { ...row, ...workOfPull(title) }
      : { ...row, title, kind: isWorkKind(kind) ? kind : null },
  );
}
