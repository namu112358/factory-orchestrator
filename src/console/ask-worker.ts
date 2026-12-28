import { parseFacts } from "./core/modes.ts";
import type { PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { visible } from "./view.ts";
import { originOf } from "./worker-url.ts";

/**
 * 管理画面の Worker にできないこと（登録した秘密の値を開ける・GitHub を読む）を、本体の Worker に頼む。
 * 頼みは D1 に置き、その ID だけを知らせる（docs/design/console.md の「過去の Issue で試す」）
 */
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

/** 本体の Worker の URL。まだ様子を置いていなければ null */
export async function workerUrlOf(env: PortsEnv, account: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT facts FROM worker_status WHERE account = ?")
    .bind(account)
    .first<{ facts: string }>();
  return originOf(parseFacts(row?.facts)?.url ?? "");
}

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
