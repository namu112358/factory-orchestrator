import * as v from "valibot";

import type { HookNotice } from "../../slack/core/hook-notice.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** 回をさかのぼって読む長さ */
export const LOOKBACK_MS = 30 * DAY_MS;

/** テレメトリは遅れて届くので、回を取ってからこれだけ待って読む */
export const SETTLE_MS = HOUR_MS;

/**
 * 最初の回がこれより古い止まりは知らせない。読む期間の端から最初の回が外れると、次の回が最初になって ID が変わるため、
 * 期間よりずっと短くする
 */
const STOP_NEWS_MS = 3 * DAY_MS;

/** 前からの記録を初めて読んだときに、終わった話を知らせない */
const RECOVERY_NEWS_MS = DAY_MS;

/**
 * 取れた回。port: 起動した口（分からなければ null）・at: 回を取った時刻・
 * loaded: リポジトリの設定の PreToolUse のフックが登録されたか（テレメトリから分からなければ null）
 */
export type HookRun = {
  issue: number;
  run: number;
  port: string | null;
  at: number;
  loaded: boolean | null;
};

type KnownRun = HookRun & { port: string; loaded: boolean };
type Outage = { first: KnownRun; runs: number };
type Recovery = Outage & { back: KnownRun };

/** 分からない回は、動いているとも、いないとも読まずに飛ばす */
const isKnown = (run: HookRun): run is KnownRun => run.port !== null && run.loaded !== null;

const grown = (outage: Outage | null, run: KnownRun): Outage =>
  outage === null ? { first: run, runs: 1 } : { ...outage, runs: outage.runs + 1 };

/** 1 つの口の、今の止まりと、直った止まり */
function outagesOf(runs: readonly KnownRun[]): { now: Outage | null; ended: Recovery[] } {
  let outage: Outage | null = null;
  const ended: Recovery[] = [];
  for (const run of runs) {
    if (!run.loaded) {
      outage = grown(outage, run);
    } else if (outage !== null) {
      ended.push({ ...outage, back: run });
      outage = null;
    }
  }
  return { now: outage, ended };
}

const noticeOf = ({ first, runs }: Outage, back: KnownRun | null): HookNotice => {
  const { port, issue, run } = back ?? first;
  return {
    kind: "hooks",
    id: `hooks:${port}:${back === null ? "stopped" : "recovered"}:${issue}:${run}`,
    port,
    issue: first.issue,
    run: first.run,
    since: first.at,
    runs,
    recoveredAt: back?.at ?? null,
  };
};

/**
 * 口ごとの知らせ。runs は取った時刻の順に渡す。同じ姿なら ID も同じで、受け手が 2 通めを捨てる。
 * stops（動いていない口）は、知らせる前に、フックを置いたリポジトリかを確かめる。recoveries はまた動いた口
 */
export function hookNotices(
  runs: readonly HookRun[],
  now: number,
): { stops: HookNotice[]; recoveries: HookNotice[] } {
  const ports = Map.groupBy(runs.filter(isKnown), ({ port }) => port);
  const outages = [...ports.values()].map(outagesOf);
  return {
    stops: outages
      .flatMap((port) => port.now ?? [])
      .filter(({ first }) => now - first.at <= STOP_NEWS_MS)
      .map((outage) => noticeOf(outage, null)),
    recoveries: outages
      .flatMap(({ ended }) => ended)
      .filter(({ back }) => now - back.at <= RECOVERY_NEWS_MS)
      .map((outage) => noticeOf(outage, outage.back)),
  };
}

const settingsSchema = v.object({
  hooks: v.object({
    PreToolUse: v.array(v.object({ hooks: v.optional(v.array(v.unknown()), []) })),
  }),
});

/** `.claude/settings.json` の文に、PreToolUse のフックがあるか。JSON として読めなければ false */
export function hasPreToolUseHook(text: string): boolean {
  try {
    const read = v.safeParse(settingsSchema, JSON.parse(text));
    return read.success && read.output.hooks.PreToolUse.some(({ hooks }) => hooks.length > 0);
  } catch {
    return false;
  }
}
