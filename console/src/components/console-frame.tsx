import { useQuery } from "@tanstack/react-query";
import { Link, type LinkProps, useRouterState } from "@tanstack/react-router";
import {
  BlocksIcon,
  FolderGit2Icon,
  HistoryIcon,
  HouseIcon,
  ListTodoIcon,
  type LucideIcon,
  PlugIcon,
  RocketIcon,
  SlidersHorizontalIcon,
  TagsIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { AccountSwitcher } from "@/components/account-switcher";
import { GitHubAvatar } from "@/components/github-avatar";
import { MenuMark, useMenuMarks } from "@/components/menu-mark";
import { RepositorySwitcher } from "@/components/repository-switcher";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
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
  to: Exclude<LinkProps["to"], undefined>;
  label: string;
  Icon: LucideIcon;
  adminOnly?: true;
  /** 右上で選んだリポジトリの 1 つを見る画面。無ければ、切り替えを出さない */
  perRepository?: true;
};

type Group = { label: string; screens: readonly Screen[] };

/** 左のメニュー。画面を足すときは、効く範囲の合うまとまりに 1 行足す */
const GROUPS: readonly Group[] = [
  {
    label: "見る",
    screens: [
      { to: "/", label: "ホーム", Icon: HouseIcon, perRepository: true },
      { to: "/status", label: "Issue の状況", Icon: ListTodoIcon, perRepository: true },
      { to: "/timeline", label: "動きの記録", Icon: HistoryIcon, perRepository: true },
    ],
  },
  {
    label: "このリポジトリの設定",
    screens: [
      { to: "/settings", label: "動かし方と枠", Icon: SlidersHorizontalIcon, perRepository: true },
      { to: "/ports", label: "起動用 API", Icon: RocketIcon, perRepository: true },
      { to: "/labels", label: "ラベル付け", Icon: TagsIcon, perRepository: true },
    ],
  },
  {
    label: "アカウント全体",
    screens: [
      { to: "/connections", label: "連携", Icon: PlugIcon },
      { to: "/repositories", label: "リポジトリの一覧", Icon: FolderGit2Icon },
      { to: "/apps", label: "GitHub App", Icon: BlocksIcon, adminOnly: true },
    ],
  },
];

/** 1 つの PR を開いたときだけの画面。左のメニューには出さない */
const TRACE = { to: "/trace", label: "PR のトレース" } as const;

type Props = {
  login: string;
  accounts: readonly string[];
  others: readonly string[];
  children: ReactNode;
};

/** shadcn/ui の dashboard-01 の外枠 */
export function ConsoleFrame({ login, accounts, others, children }: Readonly<Props>) {
  const path = useRouterState({ select: (state) => state.location.pathname });
  const screen = GROUPS.flatMap(({ screens }) => screens).find(({ to }) => to === path);
  const title = path === TRACE.to ? TRACE.label : screen?.label;
  return (
    <RepositoryProvider>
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
          <TopBar title={title ?? "管理画面"} perRepository={screen?.perRepository === true} />
          <div className="@container/main mx-auto grid w-full max-w-6xl gap-4 p-4 lg:p-6">
            {children}
          </div>
        </SidebarInset>
      </SidebarProvider>
    </RepositoryProvider>
  );
}

function Screens({ path }: Readonly<{ path: string }>) {
  const { setOpenMobile } = useSidebar();
  const admin = useQuery(appsQuery).data?.admin === true;
  const marks = useMenuMarks();
  return (
    <nav aria-label="画面">
      {GROUPS.map(({ label: group, screens }) => (
        <SidebarGroup key={group}>
          <SidebarGroupLabel>{group}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu aria-label={group}>
              {screens
                .filter((screen) => admin || screen.adminOnly !== true)
                .map(({ to, label, Icon }) => (
                  <SidebarMenuItem key={to}>
                    <SidebarMenuButton
                      isActive={path === to}
                      render={
                        <Link
                          to={to}
                          // 「/」は、どの画面の道の頭とも合う
                          activeOptions={{ exact: to === "/" }}
                          search={({ account, repository }) => ({ account, repository })}
                          onClick={() => setOpenMobile(false)}
                        />
                      }
                    >
                      <Icon />
                      <span className="truncate">{label}</span>
                      <MenuMark signs={marks(to)} />
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      ))}
    </nav>
  );
}

/** メニューが隠れている間も、どのアカウントを操作しているかを見せる */
function TopBar({ title, perRepository }: Readonly<{ title: string; perRepository: boolean }>) {
  const account = useAccount();
  const { isMobile, open } = useSidebar();
  const switching = useRepository().shown !== undefined && perRepository;
  // 狭い画面では、両方の名前は入らない。切り替えのアイコンと、開いた中にアカウントを出す
  const hidden = isMobile ? !switching : !open;
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4 lg:px-6">
      <SidebarTrigger className="-ml-2 size-10 md:size-8" />
      <h1 className="shrink-0 border-l pl-3 font-medium">{title}</h1>
      <div className="ml-auto flex min-w-0 items-center gap-4 pl-1">
        {hidden && account !== null && <CurrentAccount account={account} />}
        {account !== null && perRepository && <RepositorySwitcher account={account} />}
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
