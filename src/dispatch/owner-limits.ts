import { OWNER_LIMITS, type OwnerLimit, ownerLimitOf } from "./core/owner-limits.ts";
import { carryChoices, type ChoiceEnv, choicesIn } from "./owner-choices.ts";

const LIMITS = {
  name: OWNER_LIMITS,
  what: "同時に進める数",
  read: async (db: D1Database, repository: string): Promise<OwnerLimit[]> => {
    const found = await db
      .prepare(
        `SELECT l.login, l.kind, l.max_issues,
           EXISTS (SELECT 1 FROM fire_ports p WHERE p.account = ?2 AND p.login = l.login) AS registered
         FROM owner_limits l WHERE l.repository = ?1 ORDER BY l.login, l.kind`,
      )
      .bind(repository, repository.split("/")[0] ?? "")
      .all();
    return found.results.flatMap(ownerLimitOf);
  },
};

export const ownerLimitsIn = (env: object): readonly OwnerLimit[] => choicesIn(env, LIMITS);

/** 人が自分で選んだ、同時に進める数を重ねる */
export const carryOwnerLimits = <E extends ChoiceEnv>(
  env: E,
  previous: object | null,
): Promise<E> => carryChoices(env, previous, LIMITS);
