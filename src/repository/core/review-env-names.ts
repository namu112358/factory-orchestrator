import type { EnvName } from "./env-name.ts";

/** env-names.ts の表のうち、PR の判定（危なさ・レビューのスレッド）の設定 */
export const REVIEW_ENV_NAMES: readonly EnvName[] = [
  {
    name: "PULL_RISK_RUNS_PER_DAY",
    kind: "var",
    need: "optional",
    use: "PR の危なさの判定で、1 日に Claude へ聞く判定の回数の上限（同じ D1 に書く分をまとめて数える。既定 30。0 なら聞かない）",
  },
  {
    name: "PULL_RISK_RUNS_PER_PULL",
    kind: "var",
    need: "optional",
    use: "PR の危なさの判定で、1 つの PR について Claude へ聞く判定の回数の上限（既定 5。0 なら聞かない）",
  },
  {
    name: "PULL_RISK_USD_PER_DAY",
    kind: "var",
    need: "optional",
    use: "PR の危なさの判定で、1 日に Claude に使う費用の上限（ドルの整数。同じ D1 に書く分をまとめて数える。既定 20。聞く前に 1 回 4〜6 ドル余りを取り置くので、それより小さければ聞かない）",
  },
  {
    name: "REVIEW_THREAD_JUDGE",
    kind: "var",
    need: "optional",
    use: "判定の要るレビューのスレッドを見つけて記録するか（既定は切。今は記録だけ）",
    flag: true,
    perRepository: true,
  },
];
