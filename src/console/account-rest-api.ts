import { parseSnapshot } from "../flow/core/issue-snapshot.ts";
import { notifyWorker, targetOf } from "./ask-worker.ts";
import { parseResume, type ResumeAsk, restsOf, resumeProblem } from "./core/account-rest.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";
import { visible } from "./view.ts";

/**
 * 休みの Claude のアカウントを、本人だけが見て・再開する（docs/design/console.md の「休みのアカウントを再開する」）。
 * CONSOLE_ADMINS の人にも、ほかの人の休みは出さず、解かせない（起動は、その人の Claude の使用量を使うため）
 */
const TIMEOUT_MS = 20_000;

/** リポジトリ（小文字）ごとの、自分が登録した口のアカウントの名前。1 つも登録していなければ null */
async function accountsInUse(env: PortsEnv, account: string, me: string) {
  const { results } = await env.DB.prepare(
    `SELECT lower(repository) AS repository, lower(label) AS label FROM fire_ports
     WHERE account = ? AND login = ?`,
  )
    .bind(account, me)
    .all<{ repository: string; label: string }>();
  if (results.length === 0) return null;
  return (repository: string): ReadonlySet<string> =>
    new Set(
      results.filter((r) => r.repository === repository.toLowerCase()).map((r) => r.label.trim()),
    );
}

export async function listRests(
  env: PortsEnv,
  who: Session,
  account: string,
  now: number,
): Promise<ApiAnswer> {
  const owner = who.login.toLowerCase();
  const [inUse, found] = await Promise.all([
    accountsInUse(env, account, owner),
    env.DB.prepare(
      `SELECT r.repository, (SELECT snapshot FROM issue_snapshots
         WHERE lower(repository) = lower(r.repository) ORDER BY read_at DESC LIMIT 1) AS snapshot
       FROM repositories r
       WHERE lower(r.repository) LIKE ?2 AND ${visible("r.repository", { id: "?3", account: "?1" })}
       ORDER BY r.repository`,
    )
      .bind(account, `${account}/%`, who.view)
      .all<{ repository: string; snapshot: string | null }>(),
  ]);
  const repositories = found.results.map(({ repository, snapshot }) => {
    const using = inUse?.(repository) ?? null;
    const rests = restsOf(parseSnapshot(snapshot)?.accountRests ?? [], { owner, using, now });
    return { repository, rests };
  });
  return { status: 200, body: { repositories } };
}

async function place(env: PortsEnv, who: Session, asked: ResumeAsk, now: number): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO account_resumes (id, repository, owner, account, result, created_at)
     VALUES (?, ?, ?, ?, 'queued', ?)`,
  )
    .bind(id, asked.repository.toLowerCase(), who.login.toLowerCase(), asked.account, now)
    .run();
  return id;
}

async function resultOf(env: PortsEnv, id: string): Promise<ApiAnswer> {
  const row = await env.DB.prepare("SELECT result FROM account_resumes WHERE id = ?")
    .bind(id)
    .first<{ result: string }>();
  const result = row?.result ?? "";
  const problem = resumeProblem(result);
  if (problem === null) return { status: 200, body: { resumed: result === "resumed" } };
  return refuse(result === "not-live" ? 409 : 502, problem);
}

export async function resumeRest(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number; fetch: typeof fetch },
): Promise<ApiAnswer> {
  const asked = parseResume(given.body);
  if (asked === null) return refuse(400, "再開するアカウントの形が合いません");
  return await whenReady(async () => {
    const target = await targetOf(env, who, account, asked.repository);
    if (target === null) return refuse(400, "本体の Worker が見ていないリポジトリです");
    if (target.url === null) return refuse(409, "本体の Worker が、まだ URL を置いていません");
    const id = await place(env, who, asked, given.now);
    await notifyWorker(`${target.url}/r/${target.repository}/resume`, {
      id,
      what: "休みの再開",
      timeoutMs: TIMEOUT_MS,
      fetcher: given.fetch,
    });
    return resultOf(env, id);
  });
}
