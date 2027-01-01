/** 開いている Issue の一覧（`GET /repos/{owner}/{repo}/issues`）の、何ページもある答え（毎時の突き合わせのテストが使う） */
import { GO } from "./plan-flow.ts";

type ListPage = { rows: readonly object[]; next: number | null; after?: string };

/** 一覧の 1 ページ。next があれば、本物と同じに `Link` を付ける（道はリポジトリの ID の形） */
export function listPage({ rows, next, after = `after-${next}` }: ListPage): Response {
  if (next === null) return Response.json(rows);
  const query = new URLSearchParams({ state: "open", per_page: "100", after, page: `${next}` });
  const link = `<https://api.github.com/repositories/1/issues?${query}>; rel="next"`;
  return Response.json(rows, { headers: { link } });
}

/** 合図のラベルがある Issue が 100 件のページ（番号はページごとに違う） */
export const fullPage = (page: number) =>
  Array.from({ length: 100 }, (_, i) => ({
    number: page * 1000 + i,
    labels: GO.map((name) => ({ name })),
  }));

/** 一覧を読んだページの番号 */
export const pagesOf = (calls: readonly string[]) =>
  calls
    .map((c) => new URL(c, "https://x"))
    .filter((url) => url.pathname.endsWith("/issues"))
    .map((url) => url.searchParams.get("page"));
