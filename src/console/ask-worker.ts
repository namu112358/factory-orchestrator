import type { Service } from "../dispatch/port-crypto.ts";
import { parseFacts } from "./core/modes.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { visible } from "./view.ts";
import { originOf } from "./worker-url.ts";

/**
 * 管理画面の Worker にできないこと（登録した秘密の値を開ける・GitHub を読む）を、本体の Worker に頼む。
 * 頼みは D1 に置き、その ID だけを知らせる（docs/design/console.md の「過去の Issue で試す」）
 */
const DAY_MS = 24 * 60 * 60 * 1000;
/** 本体の Worker が外のサービスを待つ 30 秒に、前後の分を足す */
const TEST_TIMEOUT_MS = 40_000;

type Target = { repository: string; url: string | null };

export async function targetOf(
  env: PortsEnv,
  who: Session,
  account: string,
  asked: string,
): Promise<Target | null> {
  const row = await env.DB.prepare(
    `SELECT r.repository, (SELECT facts FROM worker_status WHERE account = ?3) AS facts
     FROM repositories r
     WHERE lower(r.repository) = lower(?1) AND lower(r.repository) LIKE ?4
       AND ${visible("r.repository", { id: "?2", account: "?3" })}`,
  )
    .bind(asked, who.view, account, `${account}/%`)
    .first<{ repository: string; facts: string | null }>();
  return row === null
    ? null
    : { repository: row.repository, url: originOf(parseFacts(row.facts ?? undefined)?.url ?? "") };
}

/** 本体の Worker が毎時置く様子。まだ置いていなければ null */
export async function factsOf(env: PortsEnv, account: string) {
  const row = await env.DB.prepare("SELECT facts FROM worker_status WHERE account = ?")
    .bind(account)
    .first<{ facts: string }>();
  return parseFacts(row?.facts);
}

export const workerUrlOf = async (env: PortsEnv, account: string): Promise<string | null> =>
  originOf((await factsOf(env, account))?.url ?? "");

/** 届いたかは、本体の Worker の答えでなく、D1 の結果で見る */
export async function notifyWorker(
  url: string,
  id: string,
  { fetch: fetcher, timeoutMs }: { fetch: typeof fetch; timeoutMs: number },
): Promise<void> {
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
    if (!response.ok) console.error("本体の Worker が頼みを断りました", response.status);
  } catch (error) {
    console.error("本体の Worker に頼みを知らせられませんでした", error);
  }
}

/** repository: 小文字。そのリポジトリの設定で試す。null なら、アカウントの設定で試す */
export type ConnectionTest = {
  service: Service;
  repository: string | null;
  login: string | null;
  by: string;
};

/** 本体の Worker が、登録した設定（src/dispatch/stored-connections.ts）と台帳を覚えている長さ */
const FRESH_MS = 60_000;

/** 変えたばかりの設定は、本体の Worker がまだ前のもので動いているので、試しても前の設定を確かめるだけになる */
async function justChanged(
  env: PortsEnv,
  account: string,
  { service, repository, login }: ConnectionTest,
  now: number,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 FROM connections WHERE account = ?1 AND service = ?2 AND updated_at > ?3
     UNION ALL SELECT 1 FROM slack_users WHERE account = ?1 AND login = ?4 AND updated_at > ?3
     UNION ALL SELECT 1 FROM repositories WHERE lower(repository) = ?5 AND updated_at > ?3
     LIMIT 1`,
  )
    .bind(account, service, now - FRESH_MS, login, repository)
    .first();
  return row !== null;
}

/** 本体の Worker に、今使っている設定でつながりを試させて、結果の言葉を返す（届かなければ queued か running のまま） */
export async function testConnection(
  env: PortsEnv,
  account: string,
  test: ConnectionTest,
  to: { url: string | null; path: string; now: number; fetch: typeof fetch },
): Promise<string | undefined | ApiAnswer> {
  if (to.url === null) return refuse(409, "本体の Worker が、まだ URL を置いていません");
  if (await justChanged(env, account, test, to.now)) {
    return refuse(409, "変えた設定が効くまで、1 分ほど待ってから試してください");
  }
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM connection_tests WHERE created_at <= ?").bind(to.now - DAY_MS),
    env.DB.prepare(
      `INSERT INTO connection_tests (id, service, repository, login, result, created_by, created_at)
       VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
    ).bind(id, test.service, test.repository, test.login, test.by, to.now),
  ]);
  const scope = test.repository === null ? "" : `/r/${test.repository}`;
  const asked = { fetch: to.fetch, timeoutMs: TEST_TIMEOUT_MS };
  await notifyWorker(`${to.url}${scope}/${to.path}`, id, asked);
  const row = await env.DB.prepare("SELECT result FROM connection_tests WHERE id = ?")
    .bind(id)
    .first<{ result: string }>();
  return row?.result;
}
