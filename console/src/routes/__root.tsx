import { CSPProvider } from "@base-ui/react/csp-provider";
import { useQuery } from "@tanstack/react-query";
import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import { cn } from "cn";
import { CircleUserIcon } from "lucide-react";
import type { ReactNode } from "react";
import * as v from "valibot";

import { Brand } from "@/components/brand";
import { ConnectionNote } from "@/components/connection-note";
import { ConsoleFrame } from "@/components/console-frame";
import { QueryErrorNote } from "@/components/error-note";
import { GitHubAvatar } from "@/components/github-avatar";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

import { ApiError, loginPath, meQuery } from "../lib/api.ts";

import styles from "../styles.css?url";

const chosenName = v.optional(v.fallback(v.string(), ""));
/** 選んだものは、画面を移っても、読み込み直しても残す */
const searchSchema = v.object({ account: chosenName, repository: chosenName });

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

const signedOut = (error: Error | null): error is ApiError =>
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
        {signedOut(error) ? <LoginCard accounts={error.accounts} /> : <ReadProblem error={error} />}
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

const CHOICE = "justify-start gap-2.5";

/** 非公開の App は持ち主のアカウントの人しか認可できないので、GitHub へ送る前にアカウントを選ばせる */
function LoginCard({ accounts }: Readonly<{ accounts: readonly string[] }>) {
  const choosing = accounts.length > 0;
  return (
    <Card>
      <CardHeader className="text-center">
        <CardTitle>
          <h1>ログイン</h1>
        </CardTitle>
        <CardDescription>
          {choosing
            ? "使う GitHub のアカウントか組織を選んでください。"
            : "GitHub のアカウントで、入れるリポジトリを確かめます。"}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid grid-cols-1 gap-2">
        {accounts.map((name) => (
          <a
            key={name}
            href={loginPath(name)}
            aria-label={`${name} にログイン`}
            className={cn(buttonVariants({ variant: "outline", size: "lg" }), CHOICE)}
          >
            <GitHubAvatar name={name} size="sm" />
            <span className="truncate">{name}</span>
          </a>
        ))}
        {choosing ? (
          <>
            <a
              href={loginPath()}
              className={cn(buttonVariants({ variant: "outline", size: "lg" }), CHOICE)}
            >
              <CircleUserIcon className="size-6 text-muted-foreground" />
              ほかのアカウント
            </a>
            <p className="pt-2 text-center text-xs text-muted-foreground">
              GitHub の画面が 404 になったら、戻って別のものを選んでください。
            </p>
          </>
        ) : (
          <a href={loginPath()} className={buttonVariants({ size: "lg" })}>
            GitHub でログイン
          </a>
        )}
      </CardContent>
    </Card>
  );
}
