import { useQuery } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import {
  BlocksIcon,
  FolderGit2Icon,
  GitMergeIcon,
  HistoryIcon,
  ListTodoIcon,
  type LucideIcon,
  RocketIcon,
  TagsIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { AccountSwitcher } from "@/components/account-switcher";
import { GitHubAvatar } from "@/components/github-avatar";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";

import { appsQuery } from "../lib/api.ts";
import { useAccount } from "../lib/use-account.ts";

type Screen = {
  to: "/" | "/status" | "/results" | "/deploys" | "/history" | "/labels" | "/apps";
  label: string;
  Icon: LucideIcon;
  adminOnly?: true;
};

/** 左のメニュー。画面を足すときは、ここに 1 行足す */
const SCREENS: readonly Screen[] = [
  { to: "/", label: "リポジトリ", Icon: FolderGit2Icon },
  { to: "/status", label: "今の状況", Icon: ListTodoIcon },
  { to: "/results", label: "PR の結果", Icon: GitMergeIcon },
  { to: "/deploys", label: "配布の前後", Icon: RocketIcon },
  { to: "/history", label: "切り替えの記録", Icon: HistoryIcon },
  { to: "/labels", label: "ラベル付け", Icon: TagsIcon },
  { to: "/apps", label: "GitHub App", Icon: BlocksIcon, adminOnly: true },
];

type Props = {
  login: string;
  accounts: readonly string[];
  others: readonly string[];
  children: ReactNode;
};

/** shadcn/ui の dashboard-01 の外枠 */
export function ConsoleFrame({ login, accounts, others, children }: Readonly<Props>) {
  const path = useRouterState({ select: (state) => state.location.pathname });
  const title = SCREENS.find((screen) => screen.to === path)?.label ?? "管理画面";
  return (
    <SidebarProvider>
      <Sidebar>
        {/* 狭い画面では、右上の「閉じる」と重ねない */}
        <SidebarHeader className="pr-12 md:pr-2">
          <AccountSwitcher accounts={accounts} others={others} />
        </SidebarHeader>
        <SidebarContent>
          <Screens path={path} />
        </SidebarContent>
        <SidebarFooter>
          <p className="flex items-center gap-2.5 p-2 text-sm font-medium">
            <GitHubAvatar name={login} />
            <span className="truncate">{login}</span>
          </p>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset>
        <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4 lg:px-6">
          <SidebarTrigger className="-ml-2 size-10 md:size-8" />
          <h1 className="min-w-0 truncate border-l pl-3 font-medium">{title}</h1>
          <CurrentAccount />
        </header>
        <div className="@container/main mx-auto grid w-full max-w-6xl gap-4 p-4 lg:p-6">
          {children}
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}

function Screens({ path }: Readonly<{ path: string }>) {
  const { setOpenMobile } = useSidebar();
  const admin = useQuery(appsQuery).data?.admin === true;
  return (
    <nav aria-label="画面">
      <SidebarGroup>
        <SidebarGroupContent>
          <SidebarMenu>
            {SCREENS.filter((screen) => admin || screen.adminOnly !== true).map(
              ({ to, label, Icon }) => (
                <SidebarMenuItem key={to}>
                  <SidebarMenuButton
                    isActive={path === to}
                    render={
                      <Link
                        to={to}
                        search={({ account }) => ({ account })}
                        onClick={() => setOpenMobile(false)}
                      />
                    }
                  >
                    <Icon />
                    <span>{label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ),
            )}
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    </nav>
  );
}

/** メニューが隠れている間も、どのアカウントを操作しているかを見せる */
function CurrentAccount() {
  const account = useAccount();
  const { isMobile, open } = useSidebar();
  if (account === null || (open && !isMobile)) return null;
  return (
    <p className="ml-auto flex max-w-1/2 items-center gap-2 pl-3 text-sm text-muted-foreground">
      <span className="sr-only">アカウント: </span>
      <GitHubAvatar name={account} size="sm" />
      <span className="truncate">{account}</span>
    </p>
  );
}
