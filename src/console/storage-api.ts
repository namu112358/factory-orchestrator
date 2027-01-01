import { type D1SizeRow, d1SizeView } from "../d1/core/d1-size.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import { whenReady } from "./settings-store.ts";

/**
 * 記録の置き場（D1）の大きさ。D1 は全部のアカウントで 1 つなので、どのアカウントでも同じ答えになる。
 * 合計の大きさだけで、リポジトリの名前を含まないので、アカウントに入れる人の全員に見せる（気付ける人を増やすため）
 */
export const showStorage = (env: PortsEnv, now: number): Promise<ApiAnswer> =>
  whenReady(async () => {
    // 1 日 1 行なので、直近 7 日の行はこの中に必ず入る。読めない日が続いていても、最後に読めた行は残る
    const { results } = await env.DB.prepare(
      "SELECT size, read_at AS readAt FROM d1_sizes ORDER BY day DESC LIMIT 7",
    ).all<D1SizeRow>();
    return { status: 200, body: { now, ...d1SizeView(results, now) } };
  });
