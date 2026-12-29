/** env-names.ts の表の 1 行 */

/** 値は Worker ごとの GitHub の環境に置く（secret は `WORKER_SECRET_<名前>`、var は `WORKER_VAR_<名前>`。docs/runbooks/deploy.md） */
type EnvKind = "secret" | "var";

/** optional は、機能を使うときだけ要るか、既定の値がある */
type EnvNeed = "required" | "optional";

export type EnvName = {
  /** `prefix` が true なら、この前置きで始まる名前の規則 */
  name: string;
  kind: EnvKind;
  need: EnvNeed;
  /** 短い日本語 */
  use: string;
  /** 前置きの規則の行（人ごとに名前が変わるもの）。足りないかの判定には使わない */
  prefix?: true;
  /** 入・切の値。`true`・`false` だけを受ける（ほかの値を黙って切にしないよう、配りの段で止める） */
  flag?: true;
  /**
   * 公開のログに出さない変数（ID・URL の入るもの）。GitHub の Variables の値は step の頭のログに出て伏せられないので、
   * `WORKER_VAR_<名前>` のまま Secrets に置かせる。Cloudflare では平文の変数のまま
   */
  hidden?: true;
  /**
   * リポジトリごとに変えられる設定。印の無い行は Worker で 1 つ。値は D1 の台帳に置く（core/registry.ts）ので、
   * 秘密の値には付けない
   */
  perRepository?: true;
};
