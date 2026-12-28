import { RefreshCwIcon, TriangleAlertIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";

import { loginPath } from "../lib/api.ts";

/** アカウントの全部に App を入れていると多くなるので、名前を出すのはここまで */
const SHOWN = 5;

export function InstalledNote({ names }: Readonly<{ names: readonly string[] }>) {
  if (names.length === 0) return null;
  const rest = names.length - SHOWN;
  return (
    <Alert>
      <TriangleAlertIcon />
      <AlertTitle>
        GitHub App は入っているのに、見ていないリポジトリが {names.length} 件あります
      </AlertTitle>
      <AlertDescription className="grid gap-1 wrap-anywhere">
        <span>
          {names.slice(0, SHOWN).join("、")}
          {rest > 0 && ` ほか ${rest} 件`}
        </span>
        <span>
          入れた直後なら、少し待って読み込み直してください。それでも消えなければ、インストールの知らせが届いていません。GitHub
          App の設定の「Advanced」で、失敗した配送を送り直してください。
        </span>
      </AlertDescription>
    </Alert>
  );
}

/** GitHub のトークンを持たないので、認可をもう一度通って読み直す。認可済みなら、GitHub は何も聞かずに戻す */
export function RereadInstalled({ account }: Readonly<{ account: string }>) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-muted-foreground">
      GitHub App を入れたリポジトリが出ないとき
      <a href={loginPath(account)} className={buttonVariants({ variant: "outline", size: "sm" })}>
        <RefreshCwIcon />
        GitHub から読み直す
      </a>
    </div>
  );
}
