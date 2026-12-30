import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { ModeSign } from "@/components/mode-sign";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

import { type RepositoryView, shortName } from "../lib/repository-view.ts";
import { type Sign, useSigns } from "../lib/signs.ts";

/** これより多ければ、名前で絞り込む欄を出す */
const FEW = 8;

type Props = Readonly<{ account: string; views: readonly RepositoryView[] }>;

export function RepositoryList({ account, views }: Props) {
  const [typed, setTyped] = useState("");
  const signsOf = useSigns(account);
  // 絞り込んだまま数が減って欄が消えたら、絞り込みも外す
  const word = views.length > FEW ? typed.trim().toLowerCase() : "";
  const found = views.filter(({ name }) => shortName(name).toLowerCase().includes(word));
  return (
    <section aria-labelledby="repositories" className="grid gap-2">
      <h2 id="repositories" className="text-sm font-medium text-muted-foreground">
        見ているリポジトリ <span className="font-normal">{views.length} 件</span>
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
      {found.length === 0 && (
        <p className="text-sm text-muted-foreground">
          {views.length === 0
            ? "見ているリポジトリがありません。"
            : "この名前のリポジトリはありません。"}
        </p>
      )}
      {found.length > 0 && (
        <Card className="gap-0 py-0">
          <ul>
            {found.map((view) => (
              <li key={view.name} className="not-first:border-t">
                <Item account={account} view={view} signs={signsOf(view)} />
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}

type ItemProps = Readonly<{ account: string; view: RepositoryView; signs: readonly Sign[] }>;

/** 選ぶと、そのリポジトリの設定へ進む */
function Item({ account, view, signs }: ItemProps) {
  return (
    <Link
      to="/settings"
      search={{ account, repository: view.name }}
      className="flex items-center gap-3 px-4 py-3 outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
    >
      <span className="grid min-w-0 flex-1 gap-1">
        <span className="text-sm font-medium wrap-anywhere">{shortName(view.name)}</span>
        <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          {view.repository !== undefined && <ModeSign mode={view.repository.mode} />}
          {view.repository !== undefined && signs.length > 0 && <span aria-hidden="true">·</span>}
          <Signs signs={signs} />
        </span>
      </span>
      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
    </Link>
  );
}

/** 行の高さと色をそろえるため、いちばん重いものだけを書き、残りは数にする */
function Signs({ signs: [first, ...rest] }: Readonly<{ signs: readonly Sign[] }>) {
  if (first === undefined) return null;
  return (
    <>
      <span className={cn(first.urgent && "text-destructive")}>{first.words}</span>
      {rest.length > 0 && <span>ほか {rest.length} 件</span>}
    </>
  );
}
