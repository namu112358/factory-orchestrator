import { CSPProvider } from "@base-ui/react/csp-provider";
import { useQuery } from "@tanstack/react-query";
import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import type { ReactNode } from "react";
import * as v from "valibot";

import { Brand } from "@/components/brand";
import { ConnectionNote } from "@/components/connection-note";
import { ConsoleFrame } from "@/components/console-frame";
import { QueryErrorNote } from "@/components/error-note";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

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
  // 通信が一時切れただけなら、読めている中身を残す（「stop」を押せなくしない）
  const shown = signedOut(me.error) ? undefined : me.data;
  return (
    // 部品が <style> を差し込むと CSP（style-src 'self'）に止められるので、差し込ませない
    <CSPProvider disableStyleElements>
      {me.isPending && <p className="p-6 text-muted-foreground">読み込んでいます…</p>}
      {me.isError && shown === undefined && <SignedOut error={me.error} />}
      {shown !== undefined && (
        <ConsoleFrame login={shown.login} accounts={shown.accounts} others={shown.others}>
          <ConnectionNote />
          <QueryErrorNote error={me.error} />
          <Outlet />
        </ConsoleFrame>
      )}
    </CSPProvider>
  );
}

/** ログインの前の画面。shadcn/ui の login-03 の置き方に倣う */
function SignedOut({ error }: Readonly<{ error: Error }>) {
  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-4 bg-muted p-6 dark:bg-background">
      <Brand />
      <div className="w-full max-w-sm">
        {signedOut(error) ? <LoginCard /> : <ReadProblem error={error} />}
      </div>
    </main>
  );
}

function ReadProblem({ error }: Readonly<{ error: Error }>) {
  return (
    <>
      <ConnectionNote />
      <QueryErrorNote error={error} />
    </>
  );
}

function LoginCard() {
  return (
    <Card>
      <CardHeader className="text-center">
        <CardTitle>
          <h1>ログイン</h1>
        </CardTitle>
        <CardDescription>GitHub のアカウントで、入れるリポジトリを確かめます。</CardDescription>
      </CardHeader>
      <CardContent className="grid">
        <a href="/auth/login" className={buttonVariants({ size: "lg" })}>
          GitHub でログイン
        </a>
      </CardContent>
    </Card>
  );
}
