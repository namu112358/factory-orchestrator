import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronsUpDownIcon, LogOutIcon } from "lucide-react";

import { GitHubAvatar } from "@/components/github-avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarMenuButton } from "@/components/ui/sidebar";

import { logOut, meQuery } from "../lib/api.ts";

/** shadcn/ui の sidebar-07 の NavUser に倣う */
export function UserMenu({ login }: Readonly<{ login: string }>) {
  const queries = useQueryClient();
  const leaving = useMutation({
    mutationFn: logOut,
    // 読んだ中身を捨て、だれなのかを聞き直す（401 が返り、ログインの画面に替わる）
    onSuccess: async () => {
      await queries.resetQueries({ queryKey: meQuery.queryKey });
      queries.removeQueries({ predicate: ({ queryKey }) => queryKey[0] !== meQuery.queryKey[0] });
    },
  });
  return (
    <>
      {leaving.isError && (
        <p role="alert" className="px-2 text-sm text-destructive">
          {leaving.error.message}
        </p>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={`ユーザ: ${login}`}
          disabled={leaving.isPending}
          render={
            <SidebarMenuButton className="h-12 data-popup-open:bg-sidebar-accent data-popup-open:text-sidebar-accent-foreground md:h-12" />
          }
        >
          <GitHubAvatar name={login} />
          <span className="min-w-0 flex-1 truncate font-medium">{login}</span>
          <ChevronsUpDownIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top">
          <DropdownMenuItem className="h-10 md:h-9" onClick={() => leaving.mutate()}>
            <LogOutIcon />
            ログアウト
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
