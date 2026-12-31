type Rows<R, W, H> = {
  runs: readonly R[];
  waits: readonly W[];
  heads: readonly H[];
  closedAt: number | null;
};

/** 台帳の行のうち、最後に閉じた後のものだけ（開き直しは、新しい仕事のまとまり）。rows は、handover が書き換えてよい写し */
export function sinceOpened<
  R extends { run: number; requestedAt: number },
  W extends { since: number },
  H extends { firstSeenAt: number },
>({ runs, waits, heads, closedAt }: Rows<R, W, H>) {
  const opened = closedAt ?? Number.NEGATIVE_INFINITY;
  return {
    rows: runs
      .filter((r) => r.requestedAt > opened)
      .toSorted((a, b) => a.run - b.run)
      .map((r) => ({ ...r })),
    waits: waits.filter((w) => w.since > opened).toSorted((a, b) => a.since - b.since),
    heads: heads.filter((h) => h.firstSeenAt > opened),
  };
}
