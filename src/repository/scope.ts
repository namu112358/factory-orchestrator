import {
  findWatched,
  OWN_DIRECTOR,
  repositoryEnv,
  type UnreadSettings,
  type WatchedRepository,
} from "./core/registry.ts";
import { watchedRepositoriesOf } from "./registry.ts";

type ScopeEnv = { DB: D1Database; GITHUB_REPOSITORY?: string; DIRECTOR_MODE?: string };

type Queues = {
  FIRE_QUEUE?: Queue;
  GITHUB_SYNC_QUEUE?: Queue;
  ISSUE_LABEL_QUEUE?: Queue;
  SLACK_QUEUE?: Queue;
};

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
  if (env.ISSUE_LABEL_QUEUE) queues.ISSUE_LABEL_QUEUE = tagged(env.ISSUE_LABEL_QUEUE, repository);
  if (env.SLACK_QUEUE) queues.SLACK_QUEUE = tagged(env.SLACK_QUEUE, repository);
  return { ...env, ...queues };
}

/**
 * 対象のリポジトリの環境変数。行の無いリポジトリは、渡した env そのもの。台帳を読めない間は、行で慎重型を選んでいるかも
 * しれないので、Worker の値によらず慎重型にし、自分で列にも入れない。変えさせないファイルも分からないことを、判定まで渡す
 */
function scopedEnv<E extends ScopeEnv & Queues>(
  env: E,
  watched: WatchedRepository,
  unavailable: boolean,
): Scoped<E> {
  if (watched.source === "registry")
    return withTaggedQueues(repositoryEnv(env, watched), watched.repository);
  if (!unavailable) return env;
  const unread = { unreadSettings: "unavailable" satisfies UnreadSettings };
  return { ...env, MERGE_MODE: "hitl", TRUNK_AUTO_MERGE: undefined, ...unread };
}

/**
 * env: 対象でないリポジトリは null・unavailable: 台帳を読めなかった（env は環境変数だけで決めたもの）・
 * empty: 対象のリポジトリが 1 つも無い
 */
type ScopeLookup<E> = { env: Scoped<E> | null; unavailable: boolean; empty: boolean };

/**
 * そのリポジトリの仕事で使う環境変数を引く。台帳に行があれば、行を重ねたもの。行が無く、環境変数のリポジトリなら、
 * 渡した env そのもの（重ねない。台帳を読めない間の Merge Mode と、自分で列に入れるかだけは scopedEnv が決める）。env には、重ねる前の Worker の環境変数を渡す
 */
export async function lookupScope<E extends ScopeEnv & Queues>(
  env: E,
  repository: string,
): Promise<ScopeLookup<E>> {
  const { repositories, unavailable } = await watchedRepositoriesOf(env);
  const watched = findWatched(repositories, repository);
  if (watched === undefined) return { env: null, unavailable, empty: repositories.length === 0 };
  return { env: scopedEnv(env, watched, unavailable), unavailable, empty: false };
}

/**
 * 受け口のパスの頭（`/r/<owner>/<name>`）のリポジトリの環境変数。頭の無いもの（null）は環境変数のリポジトリのもので、台帳を
 * 読めなくても Worker の環境変数で受ける。unknown: 台帳に無い・unavailable: 台帳を読めない
 */
export async function scopeOfPrefix<E extends ScopeEnv & Queues>(
  env: E,
  repository: string | null,
): Promise<Scoped<E> | "unknown" | "unavailable"> {
  const own = env.GITHUB_REPOSITORY?.trim() ?? "";
  if (repository === null && own === "") return env;
  const found = await lookupScope(env, repository ?? own);
  if (found.env !== null) return found.env;
  if (repository === null) return env;
  return found.unavailable ? "unavailable" : "unknown";
}

/**
 * リポジトリの載っていない依頼（環境変数のリポジトリのもの）の環境変数。台帳を読めない間に積んだ依頼も載っていないので、
 * 行があれば、マージに関わる設定（Merge Mode・支払い先の上限の印・変えさせないファイルと、それを当てる PR を見分ける ISSUE_BRANCH・Trunk の 2 つと、それが読む MERGE_QUEUE_CHECK）だけは行の値にする。行で止めたリポジトリ（影も）では、列に入れない
 */
export async function withOwnSettings<E extends ScopeEnv & Queues>(env: E): Promise<E> {
  const scoped = await scopeOfPrefix(env, null);
  if (typeof scoped === "string") return env;
  const row = scoped as Record<string, unknown>;
  const { MERGE_MODE, COSTS_CAPPED, PROTECTED_PATHS, unreadSettings, ISSUE_BRANCH } = row;
  const { TRUNK_MERGE_PROTECTION, MERGE_QUEUE_CHECK } = row;
  const TRUNK_AUTO_MERGE = row["DIRECTOR_MODE"] === "live" ? row["TRUNK_AUTO_MERGE"] : undefined;
  return {
    ...env,
    MERGE_MODE,
    COSTS_CAPPED,
    PROTECTED_PATHS,
    unreadSettings,
    ISSUE_BRANCH,
    TRUNK_MERGE_PROTECTION,
    TRUNK_AUTO_MERGE,
    MERGE_QUEUE_CHECK,
  };
}

export type SkipRepository = (repository: string) => Promise<boolean>;
const skipNone: SkipRepository = () => Promise.resolve(false);

/**
 * 対象のリポジトリごとの環境変数（毎時の仕事を、リポジトリごとに回すのに使う）。環境変数のリポジトリも台帳の行も無ければ、
 * 渡した env だけ（リポジトリの名前を置いていない配りも、今までどおり 1 回は回す）。台帳を読めなければ、環境変数のリポジトリだけ。
 * 台帳の行で止めたリポジトリ（paused）は入れない。行の無い環境変数のリポジトリは、止め札でも今までどおり入れる。
 * skip: 別の Worker が受け持つリポジトリか（src/github/other-account.ts）。環境変数のリポジトリには聞かない
 */
export async function watchedScopes<E extends ScopeEnv & Queues>(
  env: E,
  skip: SkipRepository = skipNone,
): Promise<Scoped<E>[]> {
  const { repositories, unavailable } = await watchedRepositoriesOf(env);
  if (repositories.length === 0) return [env];
  const scopes: Scoped<E>[] = repositories
    .filter((watched) => watched.source === "env" || watched.mode !== "paused")
    .map((watched) => scopedEnv(env, watched, unavailable));
  const kept: Scoped<E>[] = [];
  for (const scoped of scopes) {
    const own = (scoped.directorName ?? OWN_DIRECTOR) === OWN_DIRECTOR;
    if (own || !(await skip(scoped.GITHUB_REPOSITORY ?? ""))) kept.push(scoped);
  }
  return kept;
}

/** リポジトリごとに順に回す。1 つのリポジトリで落ちても、ほかのリポジトリは続ける（skip は watchedScopes と同じ） */
export async function eachWatched<E extends ScopeEnv & Queues>(
  env: E,
  run: (scoped: Scoped<E>) => Promise<void>,
  failed: (repository: string, error: unknown) => void,
  skip: SkipRepository = skipNone,
): Promise<void> {
  for (const scoped of await watchedScopes(env, skip)) {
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

/** セッションの ID → 回を取ったリポジトリ。同じセッションの記録は続けて届くので、引けた答えを覚える（引けなかった答えは覚えない） */
const claimedRepositories = new Map<string, string>();
const MAX_REMEMBERED = 1000;

function remember(sessionIds: readonly string[], repository: string): void {
  if (claimedRepositories.size + sessionIds.length > MAX_REMEMBERED) claimedRepositories.clear();
  for (const id of sessionIds) claimedRepositories.set(id, repository);
}

/**
 * セッションが `/claim` で回を取ったリポジトリの環境変数。パスの頭でリポジトリを名乗れない呼び出し（Routine の環境に 1 つだけ置く
 * OTLP の送り先）を、リポジトリに結ぶ。対象のリポジトリのオーケストレーターに順に聞く（止めたリポジトリも。終わり際の記録が届く）。
 * オーケストレーターの `sessionRun` は `/done` の後に null になるので、取ったことがあるかを答える `owner` で引く。
 * どのリポジトリでも回を取っていない・オーケストレーターに聞けない・台帳を読めないなら null
 */
export async function scopeOfSession<E extends ScopeEnv & Queues & DirectorEnv>(
  env: E,
  sessionIds: readonly string[],
): Promise<Scoped<E> | null> {
  if (sessionIds.length === 0) return null;
  const { repositories, unavailable } = await watchedRepositoriesOf(env);
  const scopeOf = (watched: WatchedRepository) => scopedEnv(env, watched, unavailable);
  const known = sessionIds.map((id) => claimedRepositories.get(id)).find((r) => r !== undefined);
  const remembered = repositories.find((watched) => watched.repository === known);
  if (remembered !== undefined) return scopeOf(remembered);
  for (const watched of repositories) {
    const scoped = scopeOf(watched);
    if (!(await hasClaimed(scoped, watched.repository, sessionIds))) continue;
    remember(sessionIds, watched.repository);
    return scoped;
  }
  return null;
}

async function hasClaimed(
  env: DirectorEnv,
  repository: string,
  sessionIds: readonly string[],
): Promise<boolean> {
  try {
    const answer = await directorOf(env).owner(sessionIds);
    return answer === "current" || answer === "stale";
  } catch (error) {
    console.error("セッションの持ち主をオーケストレーターに聞けませんでした", repository, error);
    return false;
  }
}

export function directorOf(env: DirectorEnv): ReturnType<Env["DIRECTOR"]["getByName"]> {
  return env.DIRECTOR.getByName(env.directorName ?? OWN_DIRECTOR);
}
