import { type RegistryRow, watchedRepositories, type WatchedRepository } from "./core/registry.ts";

type RegistryEnv = { DB: D1Database; GITHUB_REPOSITORY?: string; DIRECTOR_MODE?: string };

type Watched = {
  repositories: WatchedRepository[];
  /** 台帳を読めなかった（表がまだ無い・D1 が落ちている）。そのときは環境変数のリポジトリだけを返す */
  unavailable: boolean;
};

/**
 * 係が見るリポジトリを、D1 の台帳と環境変数から決める。台帳を読めなくても落とさない
 * （マイグレーションを当てる前の D1 でも、リポジトリごとに配る今までの形で動かすため）。
 */
export async function watchedRepositoriesOf(env: RegistryEnv): Promise<Watched> {
  try {
    const { results } = await env.DB.prepare(
      "SELECT repository, mode, settings FROM repositories ORDER BY repository",
    ).all<RegistryRow>();
    return { repositories: watchedRepositories(results, env), unavailable: false };
  } catch (error) {
    console.error("リポジトリの台帳を読めませんでした", error);
    return { repositories: watchedRepositories([], env), unavailable: true };
  }
}

/**
 * App を入れたリポジトリを台帳に足す。もう行のあるリポジトリは変えない（人が決めた動かし方と設定を残す）。
 * 答えは、足した名前
 */
export async function addRepositories(
  db: D1Database,
  repositories: readonly string[],
  mode: "shadow" | "paused",
  now: number,
): Promise<string[]> {
  if (repositories.length === 0) return [];
  const results = await db.batch<{ repository: string }>(
    repositories.map((repository) =>
      db
        .prepare(
          `INSERT INTO repositories (repository, mode, settings, updated_at)
           SELECT ?1, ?2, '{}', ?3
           WHERE NOT EXISTS (SELECT 1 FROM repositories WHERE lower(repository) = lower(?1))
           RETURNING repository`,
        )
        .bind(repository, mode, now),
    ),
  );
  return results.flatMap((r) => r.results.map((row) => row.repository));
}

/** App を外したリポジトリを止める（行と設定は残す。入れ直しても、人が動かし方を戻すまで止まったまま）。答えは、止めた名前 */
export async function pauseRepositories(
  db: D1Database,
  repositories: readonly string[],
  now: number,
): Promise<string[]> {
  if (repositories.length === 0) return [];
  const results = await db.batch<{ repository: string }>(
    repositories.map((repository) =>
      db
        .prepare(
          `UPDATE repositories SET mode = 'paused', updated_at = ?2
           WHERE lower(repository) = lower(?1) AND mode != 'paused' RETURNING repository`,
        )
        .bind(repository, now),
    ),
  );
  return results.flatMap((r) => r.results.map((row) => row.repository));
}
