import { Link } from "@tanstack/react-router";
import { Fragment, type ReactNode } from "react";

import { QueryErrorNote } from "@/components/error-note";

import type { RepositoryView } from "../lib/repository-view.ts";
import { useRepository } from "../lib/use-repository.tsx";

type Props = { children: (repository: string, view: RepositoryView) => ReactNode };

/** 右上で選んでいるリポジトリの分。替えたら、開いていた入力と確かめを、次のリポジトリに持ち越さない */
export function RepositoryOnly({ children }: Readonly<Props>) {
  const { views, shown, error } = useRepository();
  if (shown !== undefined)
    return <Fragment key={shown.name}>{children(shown.name, shown)}</Fragment>;
  if (views !== undefined) {
    return (
      <div className="grid gap-1 text-muted-foreground">
        <p>見ているリポジトリがありません。</p>
        <Link to="/repositories" search={({ account }) => ({ account })} className="text-info">
          リポジトリの一覧で追加する
        </Link>
      </div>
    );
  }
  if (error !== null) return <QueryErrorNote error={error} />;
  return <p className="text-muted-foreground">読み込んでいます…</p>;
}
