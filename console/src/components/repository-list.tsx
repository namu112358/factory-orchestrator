import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useState } from "react";

import { useUnsaved } from "@/components/mode-switch";
import { Input } from "@/components/ui/input";

import { needsCare, type Repository } from "../lib/api.ts";
import { MODE_LOOK } from "../lib/mode.ts";
import type { RepositoryView } from "../lib/repository-view.ts";
import { MODE_WORDS } from "../lib/words.ts";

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
    <section
      aria-labelledby="repositories"
      className={cn("-mx-3 content-start gap-2 @3xl/main:mx-0", className)}
    >
      <h2 id="repositories" className="px-3 py-1.5 text-sm font-medium text-muted-foreground">
        見ているリポジトリ <span className="font-normal">{views.length} 件</span>
      </h2>
      {views.length > FEW && (
        <Input
          type="search"
          className="mx-3 w-auto @3xl/main:mx-0 @3xl/main:w-full"
          aria-label="リポジトリを名前で絞り込む"
          placeholder="名前で絞り込む"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
        />
      )}
      {found.length === 0 && (
        <p className="px-3 text-sm text-muted-foreground">この名前のリポジトリはありません。</p>
      )}
      <ul className="grid gap-1">
        {found.map((view) => (
          <li key={view.name}>
            <Item account={account} view={view} current={view.name === shown} />
          </li>
        ))}
      </ul>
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
        "grid gap-1 rounded-lg px-3 py-2.5 outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
        // 狭い画面では、一覧を出している間は、どれも選んでいない
        current ? "@3xl/main:bg-muted" : "hover:bg-muted/60",
      )}
    >
      <span className="text-sm font-medium wrap-anywhere">{shortName(view.name)}</span>
      <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
        {view.repository === undefined ? (
          <Signs signs={signsOf(view)} />
        ) : (
          <Standing account={account} view={view} repository={view.repository} />
        )}
      </span>
    </Link>
  );
}

type StandingProps = { account: string; view: RepositoryView; repository: Repository };

function Standing({ account, view, repository }: Readonly<StandingProps>) {
  const unsaved = useUnsaved(account, repository);
  const signs = [
    ...(unsaved ? [{ words: "切り替えが未完了", urgent: true }] : []),
    ...signsOf(view),
  ];
  return (
    <>
      <span
        aria-hidden="true"
        className={cn("size-2 rounded-full", MODE_LOOK[repository.mode].dot)}
      />
      {MODE_WORDS[repository.mode]}
      {signs.length > 0 && <span aria-hidden="true">·</span>}
      <Signs signs={signs} />
    </>
  );
}

type Sign = { words: string; urgent: boolean };

/** 開かなくても分かるようにする気がかり。重い順 */
function signsOf({ repository, ports, without }: RepositoryView): Sign[] {
  const care = ports.filter(needsCare).length;
  const missing = (repository?.tools ?? []).filter((tool) => tool.state === "missing").length;
  return [
    ...(care > 0 ? [{ words: `起動用 API ${care} 件が要確認`, urgent: true }] : []),
    ...(without ? [{ words: "あなたの起動用 API なし", urgent: false }] : []),
    ...(missing > 0 ? [{ words: `ツール ${missing} つが未着`, urgent: false }] : []),
  ];
}

/** 行の高さと色をそろえるため、いちばん重いものだけを書き、残りは数にする。赤は、直すまで動かないものだけ */
function Signs({ signs: [first, ...rest] }: Readonly<{ signs: readonly Sign[] }>) {
  if (first === undefined) return null;
  return (
    <>
      <span className={cn(first.urgent && "text-destructive")}>{first.words}</span>
      {rest.length > 0 && <span>ほか {rest.length} 件</span>}
    </>
  );
}
