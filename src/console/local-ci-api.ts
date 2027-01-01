import { parseLocalCiChange, savedLocalCi } from "./core/local-ci.ts";
import { modeChoice } from "./mode-choice.ts";

/**
 * 手元の検査の記録の扱い（台帳の settings の LOCAL_CI_MODE）を、リポジトリごとに選ぶ
 * （docs/design/console.md の「手元の検査（Local CI）を選ぶ」）。見るのは、そのリポジトリを GitHub で見られる人、
 * 変えるのは、全員の push が断られうるので、管理する人（managers.ts）だけ
 */
export const localCi = modeChoice({
  name: "LOCAL_CI_MODE",
  table: "local_ci_mode_changes",
  saved: savedLocalCi,
  parse: parseLocalCiChange,
  refused: "手元の検査の設定を変えられるのは、管理する人だけです",
});
