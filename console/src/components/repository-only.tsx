import { Fragment, type ReactNode } from "react";

import { QueryErrorNote } from "@/components/error-note";

import { useRepository } from "../lib/use-repository.tsx";

type Props = { children: (repository: string) => ReactNode };

/** 右上で選んでいるリポジトリの分。替えたら、開いていた入力と確かめを、次のリポジトリに持ち越さない */
export function RepositoryOnly({ children }: Readonly<Props>) {
  const { views, shown, error } = useRepository();
  if (shown !== undefined) return <Fragment key={shown.name}>{children(shown.name)}</Fragment>;
  if (views !== undefined) {
    return <p className="text-muted-foreground">見ているリポジトリがありません。</p>;
  }
  if (error !== null) return <QueryErrorNote error={error} />;
  return <p className="text-muted-foreground">読み込んでいます…</p>;
}
