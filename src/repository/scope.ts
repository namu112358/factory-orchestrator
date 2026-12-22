import { findWatched, OWN_DIRECTOR, repositoryEnv } from "./core/registry.ts";
import { watchedRepositoriesOf } from "./registry.ts";

type ScopeEnv = { DB: D1Database; GITHUB_REPOSITORY?: string; DIRECTOR_MODE?: string };

type Queues = { FIRE_QUEUE?: Queue; GITHUB_SYNC_QUEUE?: Queue; SLACK_QUEUE?: Queue };

type DirectorEnv = { DIRECTOR: Env["DIRECTOR"]; directorName?: string };

/** そのリポジトリの仕事の中だけで使う環境変数。directorName のあるものは、台帳の行から作った */
type Scoped<E> = E & { directorName?: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** キューの依頼に載ったリポジトリ。載っていなければ（台帳を使う前からの依頼・環境変数のリポジトリの依頼）undefined */
export function repositoryOfMessage(body: unknown): string | undefined {
  return isRecord(body) && typeof body.repository === "string" ? body.repository : undefined;
}

/**
 * 送る依頼にリポジトリを載せるキュー。受け手は 1 つの Worker で、依頼がどのリポジトリのものかを依頼から読む
 * （index.ts の queue）。Issue の番号だけでは、別のリポジトリの同じ番号と見分けられない
 */
function tagged(queue: Queue, repository: string): Queue {
  const tag = (body: unknown): unknown => (isRecord(body) ? { ...body, repository } : body);
  return {
    send: (body, options) => queue.send(tag(body), options),
    sendBatch: (messages, options) =>
      queue.sendBatch(
        [...messages].map((message) => ({ ...message, body: tag(message.body) })),
        options,
      ),
  } as Queue;
}

function withTaggedQueues<E extends Queues>(env: E, repository: string): E {
  const queues: Queues = {};
  if (env.FIRE_QUEUE) queues.FIRE_QUEUE = tagged(env.FIRE_QUEUE, repository);
  if (env.GITHUB_SYNC_QUEUE) queues.GITHUB_SYNC_QUEUE = tagged(env.GITHUB_SYNC_QUEUE, repository);
  if (env.SLACK_QUEUE) queues.SLACK_QUEUE = tagged(env.SLACK_QUEUE, repository);
  return { ...env, ...queues };
}

/**
 * env: 係が見ていないリポジトリは null・unavailable: 台帳を読めなかった（env は環境変数だけで決めたもの）・
 * empty: 係が見るリポジトリが 1 つも無い
 */
type ScopeLookup<E> = { env: Scoped<E> | null; unavailable: boolean; empty: boolean };

/**
 * そのリポジトリの仕事で使う環境変数を引く。台帳に行があれば、行を重ねたもの。行が無く、環境変数のリポジトリなら、
 * 渡した env そのもの（重ねない）。env には、重ねる前の Worker の環境変数を渡す
 */
export async function lookupScope<E extends ScopeEnv & Queues>(
  env: E,
  repository: string,
): Promise<ScopeLookup<E>> {
  const { repositories, unavailable } = await watchedRepositoriesOf(env);
  const watched = findWatched(repositories, repository);
  if (watched === undefined) return { env: null, unavailable, empty: repositories.length === 0 };
  if (watched.source === "env") return { env, unavailable, empty: false };
  return {
    env: withTaggedQueues(repositoryEnv(env, watched), watched.repository),
    unavailable,
    empty: false,
  };
}

/**
 * 係が見るリポジトリごとの環境変数（毎時の仕事を、リポジトリごとに回すのに使う）。環境変数のリポジトリも台帳の行も無ければ、
 * 渡した env だけ（リポジトリの名前を置いていない配りも、今までどおり 1 回は回す）。台帳を読めなければ、環境変数のリポジトリだけ。
 * 台帳の行で止めたリポジトリ（paused）は入れない。行の無い環境変数のリポジトリは、止め札でも今までどおり入れる
 */
export async function watchedScopes<E extends ScopeEnv & Queues>(env: E): Promise<Scoped<E>[]> {
  const { repositories } = await watchedRepositoriesOf(env);
  if (repositories.length === 0) return [env];
  return repositories
    .filter((watched) => watched.source === "env" || watched.mode !== "paused")
    .map((watched) =>
      watched.source === "env"
        ? env
        : withTaggedQueues(repositoryEnv(env, watched), watched.repository),
    );
}

/** リポジトリごとに順に回す。1 つのリポジトリで落ちても、ほかのリポジトリは続ける */
export async function eachWatched<E extends ScopeEnv & Queues>(
  env: E,
  run: (scoped: Scoped<E>) => Promise<void>,
  failed: (repository: string, error: unknown) => void,
): Promise<void> {
  for (const scoped of await watchedScopes(env)) {
    try {
      await run(scoped);
    } catch (error) {
      failed(scoped.GITHUB_REPOSITORY ?? "", error);
    }
  }
}

export async function scopeFor<E extends ScopeEnv & Queues>(
  env: E,
  repository: string,
): Promise<Scoped<E> | null> {
  return (await lookupScope(env, repository)).env;
}

export function directorOf(env: DirectorEnv): ReturnType<Env["DIRECTOR"]["getByName"]> {
  return env.DIRECTOR.getByName(env.directorName ?? OWN_DIRECTOR);
}
