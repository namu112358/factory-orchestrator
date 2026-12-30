import { needsCare } from "./api.ts";
import type { RepositoryView } from "./repository-view.ts";
import { useUnsaved } from "./unsaved.ts";

export type Sign = {
  words: string;
  /** 直すまで動かないものだけ */
  urgent: boolean;
  /** 直す画面 */
  at: "/settings" | "/ports";
};

/** 開かなくても分かるようにする気がかり。重い順 */
function signsOf({ repository, ports, without }: RepositoryView, unsaved: boolean): Sign[] {
  const care = ports.filter(needsCare).length;
  const missing = (repository?.tools ?? []).filter((tool) => tool.state === "missing").length;
  const all: (Sign & { found: boolean })[] = [
    { found: unsaved, words: "切り替えが未完了", urgent: true, at: "/settings" },
    { found: care > 0, words: `起動用 API ${care} 件が要確認`, urgent: true, at: "/ports" },
    { found: without, words: "あなたの起動用 API なし", urgent: false, at: "/ports" },
    { found: missing > 0, words: `ツール ${missing} つが未着`, urgent: false, at: "/settings" },
  ];
  return all.filter(({ found }) => found);
}

/** 一覧の行とメニューの印が、同じ気がかりを出す */
export function useSigns(account: string): (view: RepositoryView) => Sign[] {
  const unsaved = useUnsaved(account);
  return (view) => signsOf(view, unsaved(view));
}
