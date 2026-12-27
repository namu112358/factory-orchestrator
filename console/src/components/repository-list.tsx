import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { CircleAlertIcon, CircleCheckIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useUnsaved } from "@/components/mode-switch";
import { ModeBadge } from "@/components/repository-heading";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

import { needsCare, type Repository } from "../lib/api.ts";
import type { RepositoryView } from "../lib/repository-view.ts";

/** これより多ければ、名前で絞り込む欄を出す */
const FEW = 8;

type Props = {
  account: string;
  views: readonly RepositoryView[];
  shown: string;
  className: string;
};

/** 選ぶと、URL に名前が残る（狭い画面で、ブラウザの「戻る」で一覧に戻れるように） */
export function RepositoryList({ account, views, shown, className }: Readonly<Props>) {
  const [typed, setTyped] = useState("");
  // 絞り込んだまま数が減って欄が消えたら、絞り込みも外す
  const word = views.length > FEW ? typed.trim().toLowerCase() : "";
  const found = views.filter(({ name }) => shortName(name).toLowerCase().includes(word));
  return (
    <section aria-labelledby="repositories" className={cn("content-start gap-3", className)}>
      <h2 id="repositories" className="flex flex-wrap items-baseline gap-x-2 text-lg font-semibold">
        見ているリポジトリ{" "}
        <span className="text-sm font-normal text-muted-foreground">{views.length} 件</span>
      </h2>
      {views.length > FEW && (
        <Input
          type="search"
          aria-label="リポジトリを名前で絞り込む"
          placeholder="名前で絞り込む"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
        />
      )}
      <Card className="gap-0 py-0">
        {found.length === 0 && (
          <p className="p-4 text-muted-foreground">この名前のリポジトリはありません。</p>
        )}
        <ul>
          {found.map((view) => (
            <li key={view.name} className="not-first:border-t">
              <Item account={account} view={view} current={view.name === shown} />
            </li>
          ))}
        </ul>
      </Card>
    </section>
  );
}

/** アカウントは左上に出ているので、持ち主の名前は省く */
const shortName = (name: string): string => name.split("/").slice(1).join("/");

type ItemProps = { account: string; view: RepositoryView; current: boolean };

function Item({ account, view, current }: Readonly<ItemProps>) {
  return (
    <Link
      to="/"
      search={(before) => ({ account: before.account, repository: view.name })}
      className={cn(
        "grid gap-1 px-4 py-3 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset",
        // 狭い画面では、一覧を出している間は、どれも選んでいない
        current ? "@3xl/main:bg-primary/10 dark:@3xl/main:bg-primary/40" : "hover:bg-muted/60",
      )}
    >
      <span className="flex items-start justify-between gap-2">
        <span className="min-w-0 font-medium wrap-anywhere">{shortName(view.name)}</span>
        {view.repository !== undefined && <ModeBadge mode={view.repository.mode} />}
      </span>
      <Signs view={view} />
      {view.repository !== undefined && <Unsaved account={account} repository={view.repository} />}
    </Link>
  );
}

function Unsaved({ account, repository }: Readonly<{ account: string; repository: Repository }>) {
  if (!useUnsaved(account, repository)) return null;
  return (
    <span className="text-xs">
      <Alarm className="text-destructive">切り替えが未完了</Alarm>
    </span>
  );
}

/** 開かなくても分かるようにする、気がかりの数 */
function Signs({ view: { repository, ports, without } }: Readonly<{ view: RepositoryView }>) {
  const care = ports.filter(needsCare).length;
  const tools = repository?.tools ?? [];
  const missing = tools.filter((tool) => tool.state === "missing").length;
  const running = tools.some((tool) => tool.state === "running");
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
      {care > 0 && <Alarm className="text-destructive">起動用 API {care} 件が要確認</Alarm>}
      {without && <Alarm className="text-warning-text">あなたの起動用 API なし</Alarm>}
      {missing > 0 && <Alarm className="text-warning-text">ツール {missing} つが未着</Alarm>}
      {missing === 0 && running && (
        <span className="flex items-center gap-1 text-muted-foreground">
          <CircleCheckIcon className="size-3.5 text-success-text" />
          ツールは動作中
        </span>
      )}
    </span>
  );
}

function Alarm({ className, children }: Readonly<{ className: string; children: ReactNode }>) {
  return (
    <span className={cn("flex items-center gap-1", className)}>
      <CircleAlertIcon className="size-3.5" />
      {children}
    </span>
  );
}
