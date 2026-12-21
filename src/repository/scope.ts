import { findWatched, namesRepository, OWN_DIRECTOR, repositoryEnv } from "./core/registry.ts";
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
 * 台帳にあるリポジトリの仕事で使う環境変数を引く。台帳に無ければ env は null（そのリポジトリの仕事はしない）。
 * unavailable: 台帳を読めなかった（行が無いのか、読めないだけかを、呼ぶ側が分ける）。
 * env には、重ねる前の Worker の環境変数を渡す
 */
export async function lookupScope<E extends ScopeEnv & Queues>(
  env: E,
  repository: string,
): Promise<{ env: Scoped<E> | null; unavailable: boolean }> {
  const { repositories, unavailable } = await watchedRepositoriesOf(env);
  const watched = findWatched(repositories, repository);
  if (watched === undefined || watched.source !== "registry") return { env: null, unavailable };
  return {
    env: withTaggedQueues(repositoryEnv(env, watched), watched.repository),
    unavailable,
  };
}

export async function scopeFor<E extends ScopeEnv & Queues>(
  env: E,
  repository: string,
): Promise<Scoped<E> | null> {
  return (await lookupScope(env, repository)).env;
}

/**
 * 指揮（Durable Object）が、自分の名前から環境変数を作る。リポジトリの名前でない名前（OWN_DIRECTOR）は、Worker の
 * 環境変数のまま。リポジトリの名前で、台帳に無ければ null
 */
export async function scopeOfDirector<E extends ScopeEnv & Queues>(
  env: E,
  name: string,
): Promise<Scoped<E> | null> {
  return namesRepository(name) ? await scopeFor(env, name) : env;
}

export function directorOf(env: DirectorEnv): ReturnType<Env["DIRECTOR"]["getByName"]> {
  return env.DIRECTOR.getByName(env.directorName ?? OWN_DIRECTOR);
}
