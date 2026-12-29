import { parseFacts } from "./core/modes.ts";
import type { PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { visible } from "./view.ts";
import { originOf } from "./worker-url.ts";

/** 管理画面の Worker が D1 に置いた頼みを、そのリポジトリの本体の Worker に知らせる */

type Target = { repository: string; url: string | null };

/** 台帳にあって、その人が見られるリポジトリと、本体の Worker の URL。無いことと見られないことは、分けずに null */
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

type Notice = { id: string; what: string; timeoutMs: number; fetcher: typeof fetch };

/** 届いたかは、本体の Worker の答えでなく、D1 の結果で見る */
export async function notifyWorker(
  url: string,
  { id, what, timeoutMs, fetcher }: Notice,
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
    if (!response.ok) console.error(`本体の Worker が${what}を断りました`, response.status);
  } catch (error) {
    console.error(`本体の Worker に${what}を知らせられませんでした`, error);
  }
}
