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
  /** 1 つも読めていないときの理由 */
  error: Error | null;
};

const NOTHING: Chosen = { views: undefined, shown: undefined, error: null };
const ChosenContext = createContext(NOTHING);

/** 上の帯の切り替えも、メニューの印も、どの画面も、同じ 1 つを使う */
export const useRepository = (): Chosen => use(ChosenContext);

/** 初めに先頭だったリポジトリ。読み直しで並びが替わっても、見ているものと「stop」の対象を替えない */
function useFirst(views: readonly RepositoryView[] | undefined): RepositoryView | undefined {
  const [name, setName] = useState<string | null>(null);
  const first = views?.find((view) => view.name === name) ?? views?.[0];
  if (first !== undefined && first.name !== name) setName(first.name);
  return first;
}

/** URL の名前は、読めた一覧にあるものだけを使う（見られないリポジトリの名前を、画面に出さない） */
export function RepositoryProvider({ children }: Readonly<{ children: ReactNode }>) {
  const account = useAccount();
  const { repository: asked } = useSearch({ from: "__root__" });
  const reading = { enabled: account !== null };
  const ports = useQuery({ ...portsQuery(account ?? ""), ...reading });
  const modes = useQuery({ ...modesQuery(account ?? ""), ...reading });
  const views = viewsOf(ports.data, modes.data);
  const first = useFirst(views);
  const shown = views?.find((view) => view.name === asked) ?? first;
  const error = ports.isError && modes.isError ? modes.error : null;
  return <ChosenContext value={{ views, shown, error }}>{children}</ChosenContext>;
}
