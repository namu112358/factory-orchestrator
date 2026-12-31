// マージにも承認にも関わらない設定の読み手を、ここに置く。関わるか迷うものは、番人のファイル（.github/CODEOWNERS）の ../repository.ts に置く

/** レビューのスレッドを第三者役の判定の対象にするか。wrangler.jsonc に書かない任意の設定なので、生成した Env の型には無い */
export const judgesReviewThreads = (env: object): boolean =>
  (env as { REVIEW_THREAD_JUDGE?: string }).REVIEW_THREAD_JUDGE === "true";
