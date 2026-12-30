import { useQuery } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import {
  BlocksIcon,
  FolderGit2Icon,
  HistoryIcon,
  ListTodoIcon,
  type LucideIcon,
  PlugIcon,
  TagsIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { AccountSwitcher } from "@/components/account-switcher";
import { GitHubAvatar } from "@/components/github-avatar";
import { RepositorySwitcher } from "@/components/repository-switcher";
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
import { UserMenu } from "@/components/user-menu";

import { appsQuery } from "../lib/api.ts";
import { useAccount } from "../lib/use-account.ts";
import { RepositoryProvider, useRepository } from "../lib/use-repository.tsx";

type Screen = {
  to: "/" | "/status" | "/history" | "/labels" | "/connections" | "/apps";
  label: string;
  Icon: LucideIcon;
  adminOnly?: true;
  /** 右上で選んだリポジトリの 1 つを見る画面。無ければ、アカウント全体の画面 */
  perRepository?: true;
};

/** 左のメニュー。画面を足すときは、ここに 1 行足す */
const SCREENS: readonly Screen[] = [
  { to: "/", label: "リポジトリ", Icon: FolderGit2Icon, perRepository: true },
  { to: "/status", label: "今の状況", Icon: ListTodoIcon, perRepository: true },
  { to: "/history", label: "切り替えの記録", Icon: HistoryIcon },
  { to: "/labels", label: "ラベル付け", Icon: TagsIcon, perRepository: true },
  { to: "/connections", label: "連携", Icon: PlugIcon },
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
  const screen = SCREENS.find(({ to }) => to === path);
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
          <UserMenu login={login} />
        </SidebarFooter>
      </Sidebar>
      <SidebarInset>
        <RepositoryProvider enabled={screen?.perRepository === true}>
          <TopBar title={screen?.label ?? "管理画面"} />
          <div className="@container/main mx-auto grid w-full max-w-6xl gap-4 p-4 lg:p-6">
            {children}
          </div>
        </RepositoryProvider>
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
                        search={({ account, repository }) => ({ account, repository })}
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
function TopBar({ title }: Readonly<{ title: string }>) {
  const account = useAccount();
  const { isMobile, open } = useSidebar();
  const switching = useRepository().shown !== undefined;
  // 狭い画面では、両方の名前は入らない。切り替えのアイコンと、開いた中にアカウントを出す
  const hidden = isMobile ? !switching : !open;
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4 lg:px-6">
      <SidebarTrigger className="-ml-2 size-10 md:size-8" />
      <h1 className="shrink-0 border-l pl-3 font-medium">{title}</h1>
      <div className="ml-auto flex min-w-0 items-center gap-4 pl-1">
        {hidden && account !== null && <CurrentAccount account={account} />}
        {account !== null && <RepositorySwitcher account={account} />}
      </div>
    </header>
  );
}

function CurrentAccount({ account }: Readonly<{ account: string }>) {
  return (
    <p className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
      <span className="sr-only">アカウント: </span>
      <GitHubAvatar name={account} size="sm" />
      <span className="truncate">{account}</span>
    </p>
  );
}
