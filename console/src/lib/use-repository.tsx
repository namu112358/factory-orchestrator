import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { createContext, type ReactNode, use, useState } from "react";

import { modesQuery, portsQuery } from "./api.ts";
import { type RepositoryView, viewsOf } from "./repository-view.ts";
import { useAccount } from "./use-account.ts";

type Chosen = {
  /** 選べるもの。まだ読めていなければ undefined */
  views: readonly RepositoryView[] | undefined;
  shown: RepositoryView | undefined;
  /** URL の名前で選んでいるか。選ばずに先頭を出しているだけなら false */
  named: boolean;
  /** 1 つも読めていないときの理由 */
  error: Error | null;
};

/** アカウント全体の画面と、まだ読めていない間 */
const NOTHING: Chosen = { views: undefined, shown: undefined, named: false, error: null };
const ChosenContext = createContext(NOTHING);

/** 上の帯の切り替えと、どの画面も、同じ 1 つを使う */
export const useRepository = (): Chosen => use(ChosenContext);

/** 初めに先頭だったリポジトリ。読み直しで並びが替わっても、見ているものと「stop」の対象を替えない */
function useFirst(views: readonly RepositoryView[] | undefined): RepositoryView | undefined {
  const [name, setName] = useState<string | null>(null);
  const first = views?.find((view) => view.name === name) ?? views?.[0];
  if (first !== undefined && first.name !== name) setName(first.name);
  return first;
}

type Props = {
  /** アカウント全体の画面では読まない */
  enabled: boolean;
  children: ReactNode;
};

/** URL の名前は、読めた一覧にあるものだけを使う（見られないリポジトリの名前を、画面に出さない） */
export function RepositoryProvider({ enabled, children }: Readonly<Props>) {
  const account = useAccount();
  const { repository: asked } = useSearch({ from: "__root__" });
  const reading = { enabled: enabled && account !== null };
  const ports = useQuery({ ...portsQuery(account ?? ""), ...reading });
  const modes = useQuery({ ...modesQuery(account ?? ""), ...reading });
  const views = viewsOf(ports.data, modes.data);
  const first = useFirst(views);
  const named = views?.find((view) => view.name === asked);
  const error = ports.isError && modes.isError ? modes.error : null;
  const chosen = { views, shown: named ?? first, named: named !== undefined, error };
  return <ChosenContext value={enabled ? chosen : NOTHING}>{children}</ChosenContext>;
}
