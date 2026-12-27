import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { QueryErrorNote } from "@/components/error-note";

type Props<T> = {
  query: Pick<UseQueryResult<T>, "data" | "error">;
  children: (data: T) => ReactNode;
};

/** リポジトリごとに並べる画面の、読み込み中・読めない・1 つも無いとき */
export function PerRepository<T extends { repositories: readonly unknown[] }>({
  query: { data, error },
  children,
}: Readonly<Props<T>>) {
  if (data === undefined) {
    return error === null ? (
      <p className="text-muted-foreground">読み込んでいます…</p>
    ) : (
      <QueryErrorNote error={error} />
    );
  }
  if (data.repositories.length === 0) {
    return <p className="text-muted-foreground">見ているリポジトリがありません。</p>;
  }
  return (
    <>
      <QueryErrorNote error={error} />
      {children(data)}
    </>
  );
}
