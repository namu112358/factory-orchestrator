import { beforeRunsMigration } from "./core/runs.ts";

/** D1 の回の列の名前。マイグレーション 0019 を当てた後は run、当てる前は round */
export type RunColumn = "run" | "round";

/**
 * 回の列のある表（session_signals・otel_events・otel_metrics・otel_spans）に書く。まず run の列で書き、
 * マイグレーション 0019 を当てる前の D1（列が round・sessions の表が無い）で落ちたら、round の列で書き直す。
 * Worker を先に配り、マイグレーションを後で当てる間（短い間）も、受け口を落とさないため。
 * 書き直す側は、sessions の表に書かない（無いので）。書く文は、同じ記録を 2 回書いても 1 行になる形にしておく
 * （先に書けた batch があっても、書き直しで重ならない）。
 */
export async function withRunColumn<T>(write: (column: RunColumn) => Promise<T>): Promise<T> {
  try {
    return await write("run");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!beforeRunsMigration(message)) throw error;
    console.warn(
      "D1 にマイグレーション 0019 がまだ当たっていないので、回の列を round として書きます",
    );
    try {
      return await write("round");
    } catch (retryError) {
      // 書き直しも落ちたら、両方の誤りを残す（run の列で落ちた理由も、調べるときに要る）
      throw new AggregateError(
        [error, retryError],
        "D1 に回の列を run でも round でも書けませんでした",
        { cause: retryError },
      );
    }
  }
}
