import { PULL_ASSIGNEE_DELAY_SECONDS } from "../github/core/pull-assignee.ts";
import type { IssueFix, ReconcileEnv } from "./sweep.ts";

/** キューの sendBatch は 1 回に 100 件まで */
const BATCH = 100;

/**
 * 毎時の突き合わせで、開いている Issue の一覧から見つけた Issue の直し（閉じた親を開け直す・止まった会話の印を外す・担当者が空の Issue と PR に担当者を入れる）を、写しのキューに
 * 積む（受け手が引き直して確かめ、書く）。積めなくても突き合わせは止めない（次の回にまた見つかる）
 */
export async function askIssueFixes(
  env: ReconcileEnv,
  requests: readonly IssueFix[],
): Promise<void> {
  for (let i = 0; i < requests.length; i += BATCH) {
    const chunk = requests.slice(i, i + BATCH);
    try {
      await env.GITHUB_SYNC_QUEUE.sendBatch(
        chunk.map((body) => ({
          body,
          // 突き合わせの直前に開いた PR でも、作った側が自分で足すのを待つ
          ...(body.kind === "pull-assignee" ? { delaySeconds: PULL_ASSIGNEE_DELAY_SECONDS } : {}),
        })),
      );
    } catch (error) {
      console.error("Issue の直しの頼みを積めませんでした", chunk.length, error);
      return;
    }
  }
}
