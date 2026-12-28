import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { ArrowUpRightIcon, PlusIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";

import { appsQuery, meQuery } from "../lib/api.ts";

const className = buttonVariants({ className: "h-10 max-w-full sm:h-8" });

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

type Install = { account: string; url: string };

function InstallLink({ account, url }: Readonly<Install>) {
  return (
    <a href={url} className={className}>
      <PlusIcon />
      <span className="truncate">{account} に GitHub App を入れる</span>
      <ArrowUpRightIcon />
    </a>
  );
}

/** 名指しでログインしたのに入れなかったアカウント（URL に名前が残る）の、App を入れる道 */
export function NotInstalled() {
  const { account } = useSearch({ from: "__root__" });
  const accounts = useQuery(meQuery).data?.accounts;
  const install = useQuery(appsQuery).data?.installs.find((one) => one.account === account);
  if (install === undefined || accounts?.includes(install.account) !== false) return null;
  return (
    <Alert>
      <AlertTitle>{install.account} には入れませんでした</AlertTitle>
      <AlertDescription className="grid grid-cols-[minmax(0,1fr)] justify-items-start gap-2">
        GitHub App がまだ入っていないか、見られるリポジトリがありません。
        <InstallLink {...install} />
      </AlertDescription>
    </Alert>
  );
}

/** App をまだどこにも入れていない人の、入れる画面。アカウントを選べないので、名前を出して並べる */
export function InstallApps() {
  const { data } = useQuery(appsQuery);
  return data?.installs.map((install) => <InstallLink key={install.account} {...install} />);
}
