import { type Mutation, useMutationState } from "@tanstack/react-query";

import type { Mode } from "./api.ts";
import type { RepositoryView } from "./repository-view.ts";

export type AskedMode = { mode: Mode; confirmed: boolean };

const PREFIX = "mode";

export const saveKey = (account: string, repository: string) => [PREFIX, account, repository];

const lastAsked = ({ options, state }: Mutation) => ({
  repository: options.mutationKey?.[2],
  mode: (state.variables as AskedMode | undefined)?.mode,
  failed: state.error !== null,
});

/** 断られた・確かめの答えを待っている・届いたか分からない切り替えが、最後に残っているか */
export function useUnsaved(account: string): (view: RepositoryView) => boolean {
  const asked = useMutationState({
    filters: { mutationKey: [PREFIX, account] },
    select: lastAsked,
  });
  return ({ name, repository }) => {
    const last = asked.findLast((one) => one.repository === name);
    // 届いていて返事だけが失われたときは、読み直した動かし方が、頼んだものと同じになる
    return repository !== undefined && last?.failed === true && last.mode !== repository.mode;
  };
}
