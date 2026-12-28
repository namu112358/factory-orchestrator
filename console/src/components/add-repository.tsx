import { useQuery } from "@tanstack/react-query";
import { ArrowUpRightIcon, PlusIcon } from "lucide-react";

import { buttonVariants } from "@/components/ui/button";

import { appsQuery } from "../lib/api.ts";

const className = buttonVariants({ className: "h-10 sm:h-8" });

/** 選んでいるアカウントの GitHub App の、リポジトリを選ぶ画面へ */
export function AddRepository({ account }: Readonly<{ account: string }>) {
  const { data } = useQuery(appsQuery);
  const install = data?.installs.find((one) => one.account === account);
  if (install === undefined) return null;
  return (
    <a href={install.url} className={className}>
      <PlusIcon />
      リポジトリを追加
      <ArrowUpRightIcon />
    </a>
  );
}

/** App をまだどこにも入れていない人の、入れる画面。アカウントを選べないので、名前を出して並べる */
export function InstallApps() {
  const { data } = useQuery(appsQuery);
  return data?.installs.map(({ account, url }) => (
    <a key={account} href={url} className={className}>
      <PlusIcon />
      <span className="truncate">{account} に GitHub App を入れる</span>
      <ArrowUpRightIcon />
    </a>
  ));
}
