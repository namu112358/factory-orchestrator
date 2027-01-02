import { LABELS } from "./labels.ts";

/**
 * 整えの回が `refined-interactive` で終えたとき、オーケストレーターが Issue に 1 回だけ書くコメントの文。
 * Routine が理由と次の手をコメントに書いていないときに備える。決まった文なので、個別の理由は入れない
 * （個別の理由は Routine が書く。docs/jobs/refine.md）。
 */
export function interactiveNote(run: number): string {
  return [
    `<!-- routines-metrics:interactive-note run=${run} -->`,
    "リファインメントを終え、**人と対話するセッションで進める**形にしました（`" +
      LABELS.human +
      "`）。オーケストレーターは実装を起動しません。",
    "",
    "- 理由: 仕組みのファイルに触る、危険度か手間のラベルが自動で進める範囲より重い、自動で調査に回せなくなったなど、人が見ながら進める線に当たったためです。個別の理由は、リファインメントのコメントか本文の 1 行に書かれています。見当たらないときは、本文を読んで人が決めてください。",
    "- 人が次にすること: 対話するセッションで進めます。AI の実装に回すなら、`" +
      LABELS.implement +
      "` を付けてから `" +
      LABELS.human +
      "` を外してください。",
  ].join("\n");
}

/**
 * 調査の回が `researched` で終えたとき、オーケストレーターが Issue に 1 回だけ書くコメントの文。1 行めの印は、調査の答えの印
 * （`routines-metrics:research run=`。docs/jobs/research.md）と別の名前にして、この文を答えと数えさせない
 */
export function researchedNote(run: number): string {
  const { human, implement, refine, research } = LABELS;
  return [
    `<!-- routines-metrics:answered-note run=${run} -->`,
    `調査を終え、**答えをこの Issue のコメントに書きました**（\`${human}\`）。このコメントに返信するだけでは、何も始まりません。`,
    "",
    "人が次にすること（どれか 1 つ）:",
    "",
    `- AI に実装させる: \`${implement}\` を付けてから \`${human}\` を外します。`,
    `- 答えをもとに Issue を整え直させる: \`${refine}\` を付けます（もう付いていれば、外して付け直す）。\`${human}\` は自動で外れます。`,
    `- もう一度調べさせる: 知りたいことを Issue に書き足してから、\`${research}\` を付けます（もう付いていれば、外して付け直す）。\`${human}\` は自動で外れます。`,
    "- もう要らない: Issue を閉じます。",
    "",
    "`type:spike` が付いていれば、先に外してください。付いたままでは、実装にも整え直しにも進みません（もう一度調べさせるときは、付いたままで構いません）。",
    `調査を始めたときに並んで付いていた \`${implement}\`・\`${refine}\` は、外してあります。続けるなら、付け直してください。`,
  ].join("\n");
}

/** 1 つのコメントの本文の長さの上限（GitHub の上限より十分小さい） */
export const MAX_NOTE_LENGTH = 4_000;
