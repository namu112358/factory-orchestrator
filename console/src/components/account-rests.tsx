import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { CirclePauseIcon, RefreshCwIcon } from "lucide-react";

import { ErrorNote } from "@/components/error-note";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

import { type AccountRest, restsQuery, resumeRest } from "../lib/api.ts";
import { formatShortTime } from "../lib/words.ts";

type Props = Readonly<{
  account: string;
  repository: string;
  /** 起動するリポジトリか。止めている間と shadow の間は、再開しても起動しない */
  live: boolean;
  className?: string;
}>;

/** ログインした人の、休みの Claude のアカウント。無い・読めない間は出さない（起動用 API は、そのまま使える） */
export function AccountRests({ account, repository, live, className }: Props) {
  const { data } = useQuery(restsQuery(account));
  const rests = data?.repositories.find((r) => r.repository === repository)?.rests ?? [];
  if (rests.length === 0) return null;
  return (
    <div className={cn("grid gap-2", className)}>
      {rests.map((rest) => (
        <Rest key={rest.account} {...{ account, repository, live, rest }} />
      ))}
    </div>
  );
}

function Rest({ account, repository, live, rest }: Props & Readonly<{ rest: AccountRest }>) {
  const queryClient = useQueryClient();
  const resume = useMutation({
    mutationFn: () => resumeRest(account, { repository, account: rest.account }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: restsQuery(account).queryKey }),
  });
  // 開いたままの画面で、過ぎた休みを出し続けないよう、描くたびに今の時刻と比べる
  if (rest.until <= Date.now()) return <Trying name={rest.account} />;
  return (
    <Alert>
      <CirclePauseIcon />
      <AlertTitle className="wrap-anywhere">
        Claude のアカウント {rest.account} の起動を休んでいます
      </AlertTitle>
      <AlertDescription>
        <p>
          仕事を受け取らずに終わる起動が続きました。Claude の使用量の上限か、Routine
          の指示文・環境の誤りが考えられます。{formatShortTime(rest.until)}{" "}
          ごろに再開する見込みです。
        </p>
        {live && (
          <>
            <p>原因を直した後は、待たずに再開できます。</p>
            <Button
              variant="outline"
              className="h-10 w-fit text-foreground sm:h-8"
              disabled={resume.isPending}
              onClick={() => resume.mutate()}
            >
              {resume.isPending ? "再開しています…" : "今すぐ再開"}
            </Button>
          </>
        )}
        <ErrorNote error={resume.error} />
      </AlertDescription>
    </Alert>
  );
}

function Trying({ name }: Readonly<{ name: string }>) {
  return (
    <Alert>
      <RefreshCwIcon />
      <AlertTitle className="wrap-anywhere">
        Claude のアカウント {name} の起動を試しています
      </AlertTitle>
      <AlertDescription>
        次に起動した AI が仕事を受け取れば、元どおりに動きます。受け取らなければ、また休みます。
      </AlertDescription>
    </Alert>
  );
}
