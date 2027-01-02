import { parseHandoverChange, savedHandover } from "./core/handover.ts";
import { modeChoice } from "./mode-choice.ts";

/**
 * ハンドオーバーモード（台帳の settings の HANDOVER_MODE）を、リポジトリごとに選ぶ（docs/design/console.md の
 * 「ハンドオーバーモードを選ぶ」）。見るのは、そのリポジトリを GitHub で見られる人、変えるのは管理する人（managers.ts）だけ
 */
export const handover = modeChoice({
  name: "HANDOVER_MODE",
  table: "handover_mode_changes",
  saved: savedHandover,
  parse: parseHandoverChange,
  refused: "ハンドオーバーモードを変えられるのは、管理する人だけです",
});
