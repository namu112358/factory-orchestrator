import { pullShape, read } from "../../github/core/schema.ts";

/** 積む実装の回の、積む相手（下の層）。issue・pr・branch: 下の層の Issue と PR とブランチ */
export type Below = { issue: number; pr: number; branch: string };

/**
 * `/done` で作る PR の置き方。base: 向き先。compareWith: 変えさせないファイルの確かめの土台。stackOn: スタックにつなぐ下の PR（つながないなら null）。
 * unlinkable: 下の PR がマージされずに閉じているので、つなげない。catchUp: 作った後に、既定のブランチの取り込みを 1 回頼む
 */
export type StackTarget = {
  base: string;
  compareWith: string;
  stackOn: number | null;
  unlinkable: boolean;
  catchUp: boolean;
};

export const unstacked = (baseBranch: string): StackTarget => ({
  base: baseBranch,
  compareWith: baseBranch,
  stackOn: null,
  unlinkable: false,
  catchUp: false,
});

/**
 * 下の PR の今の姿（`GET /pulls/{n}` の答え）から決める。読めなければ null。
 * compareWith を下の PR の頭にするのは、下の層だけが変えたファイルで上の層を断らないため。既定のブランチだと、squash で入った下の層の
 * 変更も差分に残り、ブランチの名前だと、消えた後に比べられず確かめが素通りする。
 * マージされずに閉じていても向き先を替えないのは、既定のブランチへ向けると、捨てた下の層の変更が差分に混ざるため
 */
export function stackTarget(below: Below, json: unknown, baseBranch: string): StackTarget | null {
  const pull = read(pullShape, json);
  const sha = pull?.head.sha ?? null;
  if (pull === null || sha === null) return null;
  if (pull.merged === true || pull.merged_at !== null)
    return { ...unstacked(baseBranch), compareWith: sha, catchUp: true };
  if (pull.state !== "open" && pull.state !== "closed") return null;
  const open = pull.state === "open";
  return {
    base: below.branch,
    compareWith: sha,
    stackOn: open ? below.pr : null,
    unlinkable: !open,
    catchUp: false,
  };
}
