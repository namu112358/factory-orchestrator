import type { ReactNode } from "react";

import { InstallApps } from "@/components/add-repository";
import { RereadInstalled } from "@/components/installed-note";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";

import { useAccount } from "../lib/use-account.ts";

/** 選んでいるアカウントの画面。アカウントを替えたら、開いていた入力を持ち越さない */
export function AccountOnly({ children }: Readonly<{ children: (account: string) => ReactNode }>) {
  const account = useAccount();
  if (account !== null) {
    return (
      <div key={account} className="contents">
        {children(account)}
      </div>
    );
  }
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>入れるアカウントがありません</EmptyTitle>
        <EmptyDescription>
          GitHub App を入れたアカウントの、リポジトリに入れる人だけが使えます。
        </EmptyDescription>
      </EmptyHeader>
      <InstallApps />
      <RereadInstalled />
    </Empty>
  );
}
