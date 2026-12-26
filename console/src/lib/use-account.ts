import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";

import { meQuery } from "./api.ts";

/** URL で選んだアカウント。入れないアカウントの名前なら、入れる最初のアカウント（1 つも無ければ null） */
export function useAccount(): string | null {
  const { account } = useSearch({ from: "__root__" });
  const accounts = useQuery(meQuery).data?.accounts ?? [];
  return accounts.find((name) => name === account) ?? accounts[0] ?? null;
}
