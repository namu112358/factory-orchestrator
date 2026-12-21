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
