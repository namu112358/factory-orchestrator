import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  BlocksIcon,
  FolderGit2Icon,
  HistoryIcon,
  ListTodoIcon,
  type LucideIcon,
  TagsIcon,
  WorkflowIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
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
  to: "/" | "/status" | "/history" | "/labels" | "/apps";
  label: string;
  Icon: LucideIcon;
  adminOnly?: true;
};

/** 左のメニュー。画面を足すときは、ここに 1 行足す */
const SCREENS: readonly Screen[] = [
  { to: "/", label: "リポジトリ", Icon: FolderGit2Icon },
  { to: "/status", label: "今の状況", Icon: ListTodoIcon },
  { to: "/history", label: "切り替えの記録", Icon: HistoryIcon },
  { to: "/labels", label: "ラベル付け", Icon: TagsIcon },
  { to: "/apps", label: "GitHub App", Icon: BlocksIcon, adminOnly: true },
];

type Props = { login: string; accounts: readonly string[]; children: ReactNode };

/** shadcn/ui の dashboard-01 の外枠 */
export function ConsoleFrame({ login, accounts, children }: Readonly<Props>) {
  const path = useRouterState({ select: (state) => state.location.pathname });
  const title = SCREENS.find((screen) => screen.to === path)?.label ?? "管理画面";
  return (
    <SidebarProvider>
      <Sidebar>
        <SidebarHeader>
          <Brand />
        </SidebarHeader>
        <SidebarContent>
          <Screens path={path} />
        </SidebarContent>
        <SidebarFooter>
          <p className="flex items-center gap-2.5 p-2 text-sm font-medium">
            <span
              aria-hidden="true"
              className="grid size-8 shrink-0 place-items-center rounded-full bg-primary/10 text-info uppercase dark:bg-primary/40"
            >
              {login.slice(0, 1)}
            </span>
            <span className="truncate">{login}</span>
          </p>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset>
        <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4 lg:px-6">
          <SidebarTrigger className="-ml-2 size-10 md:size-8" />
          <h1 className="min-w-0 truncate border-l pl-3 font-medium">{title}</h1>
          <AccountSelect accounts={accounts} />
        </header>
        <div className="@container/main mx-auto grid w-full max-w-6xl gap-4 p-4 lg:p-6">
          {children}
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}

export function Brand() {
  return (
    <p className="flex items-center gap-2.5 p-2 text-base font-semibold">
      <span className="grid size-8 place-items-center rounded-lg bg-primary text-primary-foreground">
        <WorkflowIcon className="size-4.5" />
      </span>
      管理画面
    </p>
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
                    render={<Link to={to} search={true} onClick={() => setOpenMobile(false)} />}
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

function AccountSelect({ accounts }: Readonly<{ accounts: readonly string[] }>) {
  const account = useAccount();
  const navigate = useNavigate();
  if (account === null) return null;
  return (
    <NativeSelect
      aria-label="アカウント"
      className="ml-auto max-w-1/2 [&>select]:h-10 md:[&>select]:h-9"
      value={account}
      onChange={(event) => void navigate({ to: ".", search: { account: event.target.value } })}
    >
      {accounts.map((name) => (
        <NativeSelectOption key={name} value={name}>
          {name}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );
}
