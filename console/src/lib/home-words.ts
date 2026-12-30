import type { AccountRest, Mode } from "./api.ts";
import { isMine, type Slots } from "./slots.ts";
import type { Hold, RepositoryStatus, Standing } from "./status-api.ts";
import { formatShortTime } from "./words.ts";

/** 動かしていないリポジトリでは、ほかの理由より先に出す */
const NOT_LIVE: Readonly<Partial<Record<Mode, string>>> = {
  paused: "止めています。新しい AI の起動も、GitHub への書き込みもしません。",
  shadow: "試しに動かしています。することを記録するだけで、起動も書き込みもしません。",
};

const WAITS: Readonly<Record<Hold, string>> = {
  blocked: "前提の Issue を待っている",
  overlap: "同じファイルに触る Issue を待っている",
  "person-pull": "人の PR が進めている",
  // 枠のほかにも上限があるので、枠だけを原因と言い切らない
  order: "起動の順番を待っている",
  stopped: "リポジトリを動かしていない",
  unknown: "理由は次の見直しで分かる",
};

const FULL = "枠が空くのを待っている";

/** この Issue が始まるための枠の空き。どの枠か分からなければ、全部の空き */
const freeFor = ({ waits_slot: kind }: Standing, { lanes, free }: Slots): number | null =>
  kind === null ? free : (lanes.find((lane) => lane.kind === kind)?.free ?? null);

function reasonsOf(waiting: readonly Standing[], slots: Slots): string {
  const reasonOf = (issue: Standing): string => {
    const hold = issue.hold ?? "unknown";
    return hold === "order" && freeFor(issue, slots) === 0 ? FULL : WAITS[hold];
  };
  return [...Map.groupBy(waiting, reasonOf)]
    .toSorted(([, a], [, b]) => b.length - a.length)
    .map(([reason, issues]) => `${reason} ${issues.length} 件`)
    .join("・");
}

function waitingWords(waiting: readonly Standing[], slots: Slots): string {
  if (waiting.length === 0) return "あなたの Issue で、始まるのを待っているものはありません。";
  const idle = waiting.filter((issue) => (freeFor(issue, slots) ?? 0) > 0);
  if (idle.length === 0) {
    return `あなたの Issue が ${waiting.length} 件、始まるのを待っています（${reasonsOf(waiting, slots)}）。`;
  }
  const rest = waiting.length - idle.length;
  const others = rest === 0 ? "" : `ほかに ${rest} 件も待っています。`;
  return `枠は空いていますが、あなたの Issue が ${idle.length} 件始まっていません（${reasonsOf(idle, slots)}）。${others}`;
}

/** 動いている数と、枠が空いているのに待ちがあるときの理由 */
export function summaryWords(status: RepositoryStatus, me: string, slots: Slots): string {
  const stopped = NOT_LIVE[status.mode];
  if (stopped !== undefined) return stopped;
  if (status.read_at === null) return "まだ読み取っていません。本体の Worker が毎時読み取ります。";
  const running = slots.used
    ? `AI が ${slots.used} 本動いています。`
    : "動いている AI はありません。";
  const waiting = status.issues.filter((issue) => issue.place === "waiting" && isMine(issue, me));
  return `${running}${waitingWords(waiting, slots)}`;
}

/** 自分の休みのアカウント。動かしていない間は、休みが明けても起動しないので出さない */
export const restWords = (mode: Mode, rests: readonly AccountRest[]): string[] =>
  mode === "live"
    ? rests
        .filter((rest) => rest.resting)
        .map(
          ({ account, until }) =>
            `あなたの Claude のアカウント ${account} の起動を休んでいます。${formatShortTime(until)} ごろに再開する見込みです（「起動用 API」の画面で確かめられます）。`,
        )
    : [];
