/** 分けた PR の残りを続けた・続けずに人を待ったときに、オーケストレーターが Issue に 1 回だけ書くコメントの文 */
import { LABELS } from "../../flow/core/labels.ts";
import { noteItems } from "../../flow/core/leftovers.ts";
import type { Remaining } from "../../flow/core/remaining.ts";
import { type ContinueWait, MAX_CONTINUES } from "./continue.ts";

/** no-signal: 続けてよかったが、マージの前に人が next:implement を外していた */
export type HeldBack = ContinueWait | "no-signal";

const WHY: Readonly<Record<HeldBack, string>> = {
  "no-remaining": "残りが、決まった形で送られていません。",
  "off-scope":
    "残りが Issue の「受入条件」のすぐ下の行と一致しないか、始めた後に「目的」か「受入条件」が変わりました。",
  "too-heavy":
    "危険度か手間が、自動で始めてよい上限を超えているか、始めたときより重いか、付いていません。",
  "guarded-files":
    "残りで触るファイルが分からないか、番人・仕組みのファイルか、AI の回に変えさせないファイルに当たります。",
  "needs-human": "残りに、人の操作か答え、配った後の確かめが要ります。",
  "no-progress": "前の続きから、残りの受入条件が減っていません。",
  held: "人待ちか人が進めるラベルが付いているか、リポジトリを止めています。",
  "untrusted-author": "Issue を書いた人に書き込みの権限があると確かめられません。",
  limit: `人が合図を付けてから自動で続けるのは ${MAX_CONTINUES} 回までで、使い切りました。`,
  "no-signal": `マージの前に \`${LABELS.implement}\` が外されました。`,
};

const listOf = ({ criteria }: Remaining): string[] => noteItems(criteria).map((c) => `- ${c}`);

export const continuedNote = (run: number, count: number, remaining: Remaining): string =>
  [
    `<!-- routines-metrics:continued run=${run} -->`,
    `PR がマージされたので、**残りの実装を自動で続けます**（${count} 回め。${MAX_CONTINUES} 回まで）。`,
    "",
    "残っている受入条件:",
    "",
    ...listOf(remaining),
    "",
    `次にすること: ${noteItems([remaining.next]).join("")}`,
    "",
    `止めるなら、\`${LABELS.human}\` を付けてください。`,
  ].join("\n");

export const heldBackNote = (run: number, why: HeldBack, remaining: Remaining | null): string =>
  [
    `<!-- routines-metrics:continue-held run=${run} -->`,
    "PR はマージされましたが、**残りの実装を自動では続けず、人を待っています**。",
    "",
    `- 理由: ${WHY[why]}`,
    ...(remaining === null
      ? []
      : ["- 残っている受入条件:", ...listOf(remaining).map((l) => `  ${l}`)]),
    `- 人が次にすること: 受入条件を満たしていれば Issue を閉じます。AI に続けさせるなら、\`${LABELS.help}\` を外してから \`${LABELS.implement}\` を付けます。`,
  ].join("\n");
