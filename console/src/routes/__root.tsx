import { CSPProvider } from "@base-ui/react/csp-provider";
import { useQuery } from "@tanstack/react-query";
import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import type { ReactNode } from "react";
import * as v from "valibot";

import { ConsoleHeader } from "@/components/console-header";
import { ErrorNote } from "@/components/error-note";
import { buttonVariants } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";

import { ApiError, meQuery } from "../lib/api.ts";

import styles from "../styles.css?url";

const searchSchema = v.object({ account: v.optional(v.fallback(v.string(), "")) });

export const Route = createRootRoute({
  validateSearch: searchSchema,
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "管理画面" },
    ],
    links: [{ rel: "stylesheet", href: styles }],
  }),
  shellComponent: Shell,
  component: Console,
  notFoundComponent: () => <p className="text-muted-foreground">この URL の画面はありません。</p>,
});

function Shell({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="ja">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

const signedOut = (error: Error | null): boolean =>
  error instanceof ApiError && error.status === 401;

function Console() {
  const me = useQuery(meQuery);
  return (
    // 部品が <style> を差し込むと CSP（style-src 'self'）に止められるので、差し込ませない
    <CSPProvider disableStyleElements>
      <div className="mx-auto grid max-w-3xl gap-5 px-4 py-5 sm:py-8">
        {me.isPending && <p className="text-muted-foreground">読み込んでいます…</p>}
        {me.isError && <SignedOut error={me.error} />}
        {me.data !== undefined && !signedOut(me.error) && (
          <>
            <ConsoleHeader login={me.data.login} accounts={me.data.accounts} />
            <main className="grid gap-4">
              <Outlet />
            </main>
          </>
        )}
      </div>
    </CSPProvider>
  );
}

function SignedOut({ error }: Readonly<{ error: Error }>) {
  if (!signedOut(error)) return <ErrorNote error={error} />;
  return (
    <Empty className="min-h-[70dvh]">
      <EmptyHeader>
        <EmptyTitle>
          <h1>管理画面</h1>
        </EmptyTitle>
        <EmptyDescription>GitHub のアカウントで、入れるリポジトリを確かめます。</EmptyDescription>
      </EmptyHeader>
      <a href="/auth/login" className={buttonVariants({ size: "lg" })}>
        GitHub でログイン
      </a>
    </Empty>
  );
}
