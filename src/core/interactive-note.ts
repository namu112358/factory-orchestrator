import { LABELS } from "./labels.ts";

/**
 * 整えの回が `refined-interactive` で終えたとき、係が Issue に 1 回だけ書くコメントの文（Issue #332）。
 * Routine が理由と次の手をコメントに書いていないときに備える。決まった文なので、個別の理由は入れない
 * （個別の理由は Routine が書く。docs/jobs/refine.md）。
 */
export function interactiveNote(run: number): string {
  return [
    `<!-- routines-metrics:interactive-note run=${run} -->`,
    "リファインメントを終え、**人と対話するセッションで進める**形にしました（`" +
      LABELS.interactive +
      "`）。係は実装を起動しません。",
    "",
    "- 理由: 仕組みのファイルに触るなど、人が見ながら進める線に当たったためです。個別の理由は、リファインメントのコメントか本文の 1 行に書かれています。見当たらないときは、本文を読んで人が決めてください。",
    "- 人が次にすること: 対話するセッションで進めます。AI の実装に回すなら、`" +
      LABELS.interactive +
      "` を外して `" +
      LABELS.auto +
      "` を付けてください。",
  ].join("\n");
}

/** 1 つのコメントの本文の長さの上限（GitHub の上限より十分小さい） */
export const MAX_NOTE_LENGTH = 4_000;
