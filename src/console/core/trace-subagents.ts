/** サブエージェントの記録を時刻で結ぶところ。確かな ID が無いので、決まりは docs/design/console.md の「PR のトレース」に置く */

export type ReviewRow = { verdict: "stop" | "pass"; at: number };
export type Verdict = ReviewRow["verdict"];

/** フックが合否を書く時刻は、サブエージェントの終わりと少しずれる（queries/pull-timeline.sql と同じ幅） */
const REVIEW_GAP_MS = 4000;

/**
 * レビューの記録に合うサブエージェントと、その合否。1 つの記録に 2 つ以上合えば、どれがレビュー役か決められないので、
 * ほかの記録とは 1 つだけで合っていても入れない
 */
export function reviewers(
  ends: readonly { agent: string; at: number }[],
  reviews: readonly ReviewRow[],
): Map<string, Verdict> {
  const matches = reviews.map(({ verdict, at }) => {
    const near = ends.filter((end) => Math.abs(end.at - at) < REVIEW_GAP_MS);
    return { verdict, agents: [...new Set(near.map((end) => end.agent))] };
  });
  const unsure = new Set(matches.flatMap(({ agents }) => (agents.length > 1 ? agents : [])));
  const sure = matches.flatMap(({ verdict, agents }) =>
    agents.filter((agent) => !unsure.has(agent)).map((agent) => ({ agent, verdict })),
  );
  const stopped = new Set(sure.flatMap((one) => (one.verdict === "stop" ? [one.agent] : [])));
  return new Map(sure.map(({ agent }) => [agent, stopped.has(agent) ? "stop" : "pass"]));
}

type Call = { at: number; cost_usd: number | null };
type Share = { cost_usd: number; estimate: "time" | "time-shared" };

/** 記録の時刻のずれを見込む幅（queries/pull-timeline.sql の sub_cost と同じ） */
const COST_GAP_MS = 1500;

type Ran = { agent: string; start: number; end: number };

const runningAt = (at: number, ran: readonly Ran[]): string[] => {
  const near = ran.filter(({ start, end }) => at >= start - COST_GAP_MS && at <= end + COST_GAP_MS);
  return [...new Set(near.map(({ agent }) => agent))];
};

const added = (before: Share | undefined, usd: number, isShared: boolean): Share => ({
  cost_usd: (before?.cost_usd ?? 0) + usd,
  estimate: isShared ? "time-shared" : (before?.estimate ?? "time"),
});

/** agent_id の無い呼び出しの費用を、そのとき動いていたサブエージェントに等分する。left は、どれとも結べない呼び出し */
export function shareByTime<T extends Call>(
  calls: readonly T[],
  ran: readonly Ran[],
): { shares: Map<string, Share>; left: T[] } {
  const shares = new Map<string, Share>();
  const left: T[] = [];
  for (const call of calls) {
    const agents = runningAt(call.at, ran);
    if (call.cost_usd === null || agents.length === 0) {
      left.push(call);
      continue;
    }
    const usd = call.cost_usd / agents.length;
    for (const agent of agents) {
      shares.set(agent, added(shares.get(agent), usd, agents.length > 1));
    }
  }
  return { shares, left };
}
