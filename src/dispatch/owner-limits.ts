import { OWNER_LIMITS, type OwnerLimit, ownerLimitOf } from "./core/owner-limits.ts";

type LimitEnv = { DB: D1Database; GITHUB_REPOSITORY?: string };

const missingTable = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("no such table");

async function read(env: LimitEnv): Promise<OwnerLimit[]> {
  const repository = (env.GITHUB_REPOSITORY ?? "").trim().toLowerCase();
  if (repository === "") return [];
  const found = await env.DB.prepare(
    `SELECT l.login, l.kind, l.max_issues,
       EXISTS (SELECT 1 FROM fire_ports p WHERE p.account = ?2 AND p.login = l.login) AS registered
     FROM owner_limits l WHERE l.repository = ?1 ORDER BY l.login, l.kind`,
  )
    .bind(repository, repository.split("/")[0] ?? "")
    .all();
  return found.results.flatMap(ownerLimitOf);
}

export const ownerLimitsIn = (env: object): readonly OwnerLimit[] =>
  ((env as Record<string, unknown>)[OWNER_LIMITS] as readonly OwnerLimit[] | undefined) ?? [];

/**
 * 人が自分で選んだ、同時に進める数を重ねる。選んだ人がいなければ、渡した env そのもの。D1 が答えないときは、前に読めた数の
 * まま動く（一時の失敗で、減らした人の数を戻さない）
 */
export async function carryOwnerLimits<E extends LimitEnv>(
  env: E,
  previous: object | null,
): Promise<E> {
  let owners: readonly OwnerLimit[] = [];
  try {
    owners = await read(env);
  } catch (error) {
    if (!missingTable(error)) {
      console.error("人が選んだ、同時に進める数を読めないので、前に読めた数のまま動きます", error);
      owners = ownerLimitsIn(previous ?? {});
    }
  }
  return owners.length === 0 ? env : { ...env, [OWNER_LIMITS]: owners };
}
