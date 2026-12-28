import { useNavigate } from "@tanstack/react-router";
import { ChevronsUpDownIcon } from "lucide-react";

import { Brand } from "@/components/brand";
import { GitHubAvatar } from "@/components/github-avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuLinkItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarMenuButton, useSidebar } from "@/components/ui/sidebar";

import { loginPath } from "../lib/api.ts";
import { useAccount } from "../lib/use-account.ts";

type Props = { accounts: readonly string[]; others: readonly string[] };

/** shadcn/ui の sidebar-07 の TeamSwitcher に倣う */
export function AccountSwitcher({ accounts, others }: Readonly<Props>) {
  const account = useAccount();
  const navigate = useNavigate();
  const { setOpenMobile } = useSidebar();
  if (account === null && others.length === 0) return <Brand />;
  const choose = (name: string) => {
    setOpenMobile(false);
    void navigate({ to: ".", search: { account: name } });
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={account === null ? "アカウントを選ぶ" : `アカウント: ${account}`}
        render={
          <SidebarMenuButton className="h-12 data-popup-open:bg-sidebar-accent data-popup-open:text-sidebar-accent-foreground md:h-12" />
        }
      >
        {account !== null && <GitHubAvatar name={account} />}
        <span className="grid min-w-0 flex-1 leading-tight">
          <span className="truncate font-semibold">{account ?? "アカウントを選ぶ"}</span>
          <span className="truncate text-xs text-muted-foreground">管理画面</span>
        </span>
        <ChevronsUpDownIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuGroup>
          <DropdownMenuLabel>アカウント</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={account} onValueChange={choose}>
            {accounts.map((name) => (
              <DropdownMenuRadioItem key={name} value={name} closeOnClick className="h-10 md:h-9">
                <GitHubAvatar name={name} size="sm" />
                <span className="truncate">{name}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          {others.map((name) => (
            <DropdownMenuLinkItem
              key={name}
              aria-label={`${name} にログイン`}
              href={loginPath(name)}
              className="h-10 md:h-9"
            >
              <GitHubAvatar name={name} size="sm" />
              <span className="truncate">{name}</span>
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">ログイン</span>
            </DropdownMenuLinkItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
