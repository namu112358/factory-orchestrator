/** 読み取りのトークンで GitHub の一覧を最後のページまで読む所と、読めなかった誤り */

export type ReadOutcome = "ok" | "not-found" | "failed" | "rate-limited" | "skipped";

export class ReadError extends Error {
  readonly outcome: ReadOutcome;
  /** 読む権限が無い（上限の 403 は含まない） */
  readonly denied: boolean;

  constructor(message: string, outcome: ReadOutcome, denied = false) {
    super(message);
    this.outcome = outcome;
    this.denied = denied;
  }
}

/** 答えの `Link` に次のページがあるか。URL を呼ばない理由は observe.ts の lastPage と同じ */
export const hasNextPage = (link: string | undefined): boolean =>
  link?.split(",").some((part) => /;\s*rel="next"\s*$/u.test(part)) ?? false;

type RowsPage = { rows: unknown; link: string | undefined };

/** 一覧を、全部のページ読む（落ちたチェックが後ろのページにあっても見落とさないため） */
export async function readAllRows(
  kind: string,
  readPage: (query: { per_page: number; page?: number }) => Promise<RowsPage>,
): Promise<unknown[]> {
  const all: unknown[] = [];
  for (let page = 1; ; page++) {
    const { rows, link } = await readPage({ per_page: 100, ...(page > 1 ? { page } : {}) });
    // 空と読むと、後ろのページの落ちたチェックを見落とす
    if (!Array.isArray(rows)) {
      throw new ReadError(`GitHub の API の答えを読めません（${kind}）`, "failed");
    }
    all.push(...rows);
    if (!hasNextPage(link)) return all;
  }
}
