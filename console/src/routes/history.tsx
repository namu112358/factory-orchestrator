import { createFileRoute, redirect } from "@tanstack/react-router";

/** 「切り替えの記録」の画面があった URL。その画面と同じに、アカウントのすべてのリポジトリの切り替えを出す */
export const Route = createFileRoute("/history")({
  beforeLoad: ({ search: { account, repository } }) => {
    const search = { account, repository, kind: "mode", all: true } as const;
    throw redirect({ to: "/timeline", search, replace: true });
  },
});
