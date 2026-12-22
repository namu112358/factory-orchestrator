import type { ParentReopenRequest } from "../github/core/parent-issue.ts";
import type { ReconcileEnv } from "./sweep.ts";

/** キューの sendBatch は 1 回に 100 件まで */
const BATCH = 100;

/**
 * 毎時の突き合わせで、親を持つ開いた子から、親を開け直してよいかの確かめを写しのキューに積む（Webhook の取りこぼしを拾う。
 * 書くのは写しの受け手）。積めなくても突き合わせは止めない
 */
export async function askParentReopen(
  env: ReconcileEnv,
  requests: readonly ParentReopenRequest[],
): Promise<void> {
  for (let i = 0; i < requests.length; i += BATCH) {
    const chunk = requests.slice(i, i + BATCH);
    try {
      await env.GITHUB_SYNC_QUEUE.sendBatch(chunk.map((body) => ({ body })));
    } catch (error) {
      console.error("親の Issue を開け直す確かめを積めませんでした", chunk.length, error);
      return;
    }
  }
}
