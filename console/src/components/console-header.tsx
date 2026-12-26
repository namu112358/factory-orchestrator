import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";

import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";

import { appsQuery } from "../lib/api.ts";
import { useAccount } from "../lib/use-account.ts";

const tab =
  "flex h-9 flex-1 items-center justify-center rounded-md px-3 text-sm font-medium whitespace-nowrap text-muted-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=page]:bg-background aria-[current=page]:text-foreground aria-[current=page]:shadow-sm sm:h-7 sm:flex-none dark:aria-[current=page]:bg-input/50";

export function ConsoleHeader({
  login,
  accounts,
}: Readonly<{ login: string; accounts: string[] }>) {
  const account = useAccount();
  const navigate = useNavigate();
  const admin = useQuery(appsQuery).data?.admin === true;
  return (
    <header className="grid gap-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">管理画面</h1>
          <p className="text-sm text-muted-foreground">{login} さん</p>
        </div>
        {account !== null && (
          <NativeSelect
            aria-label="アカウント"
            className="[&>select]:h-10 sm:[&>select]:h-8"
            value={account}
            onChange={(event) =>
              void navigate({ to: ".", search: { account: event.target.value } })
            }
          >
            {accounts.map((name) => (
              <NativeSelectOption key={name} value={name}>
                {name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </div>
      <nav aria-label="画面" className="flex flex-wrap rounded-lg bg-muted p-1 sm:w-fit">
        <Link to="/" search={true} className={tab}>
          リポジトリ
        </Link>
        <Link to="/status" search={true} className={tab}>
          今の状況
        </Link>
        <Link to="/history" search={true} className={tab}>
          切り替えの記録
        </Link>
        <Link to="/labels" search={true} className={tab}>
          ラベル付け
        </Link>
        {admin && (
          <Link to="/apps" search={true} className={tab}>
            GitHub App
          </Link>
        )}
      </nav>
    </header>
  );
}
