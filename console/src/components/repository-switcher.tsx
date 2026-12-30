import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronsUpDownIcon, FolderGit2Icon } from "lucide-react";
import { useState } from "react";

import { GitHubAvatar } from "@/components/github-avatar";
import { ModeSign } from "@/components/mode-sign";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { Input } from "@/components/ui/input";

import { type RepositoryView, shortName } from "../lib/repository-view.ts";
import { useRepository } from "../lib/use-repository.tsx";

/** 上の帯の右に置く、リポジトリの切り替え。選んだ名前は URL に残す */
export function RepositorySwitcher({ account }: Readonly<{ account: string }>) {
  const { views, shown } = useRepository();
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  if (views === undefined || shown === undefined) return null;
  const choose = (repository: string | null) => {
    if (repository === null) return;
    // 「動きの記録」の種類の絞りは残し、すべてのリポジトリを見ていたら、選んだ 1 つに替える
    void navigate({ to: ".", search: ({ kind }) => ({ account, repository, kind }) });
  };
  return (
    <Combobox
      items={views.map((view) => view.name)}
      value={shown.name}
      onValueChange={choose}
      open={open}
      onOpenChange={setOpen}
      autoHighlight
    >
      <ComboboxTrigger
        aria-label={`リポジトリ: ${shown.name}`}
        render={
          <Button variant="outline" className="h-10 min-w-0 shrink justify-start px-2 md:h-8" />
        }
      >
        <GitHubAvatar name={account} size="sm" />
        <span className="truncate">{shortName(shown.name)}</span>
        <ChevronsUpDownIcon className="text-muted-foreground" />
      </ComboboxTrigger>
      <ComboboxContent align="end" className="w-80" aria-label="リポジトリを選ぶ">
        <p className="flex items-center gap-2 px-3 pt-3 text-sm">
          <span className="sr-only">アカウント: </span>
          <GitHubAvatar name={account} size="sm" />
          <span className="truncate font-medium">{account}</span>
        </p>
        <div className="p-2">
          <ComboboxInput
            aria-label="リポジトリを探す"
            placeholder="リポジトリを探す"
            render={<Input className="h-10 md:h-8" />}
          />
        </div>
        <ComboboxEmpty>この名前のリポジトリはありません。</ComboboxEmpty>
        <ComboboxList>
          {(name: string) => (
            <Choice key={name} name={name} view={views.find((view) => view.name === name)} />
          )}
        </ComboboxList>
        <ManageLink account={account} onLeave={() => setOpen(false)} />
      </ComboboxContent>
    </Combobox>
  );
}

type ManageLinkProps = { account: string; onLeave: () => void };

/** 選んでいるものは替えずに、「リポジトリの一覧」の画面へ */
function ManageLink({ account, onLeave }: Readonly<ManageLinkProps>) {
  return (
    <div className="border-t p-1">
      <Link
        to="/repositories"
        search={({ repository }) => ({ account, repository })}
        onClick={onLeave}
        className={buttonVariants({
          variant: "ghost",
          className: "h-10 w-full justify-start px-2 font-normal md:h-8",
        })}
      >
        <FolderGit2Icon />
        リポジトリを追加・整理
      </Link>
    </div>
  );
}

type ChoiceProps = { name: string; view: RepositoryView | undefined };

function Choice({ name, view }: Readonly<ChoiceProps>) {
  return (
    <ComboboxItem value={name} className="min-h-10 md:min-h-8">
      <span className="min-w-0 flex-1 wrap-anywhere">{shortName(name)}</span>
      {view?.repository !== undefined && (
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <ModeSign mode={view.repository.mode} />
        </span>
      )}
    </ComboboxItem>
  );
}
