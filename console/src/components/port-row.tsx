import { useMutation, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  type LucideIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote } from "@/components/error-note";
import { RenamePort } from "@/components/rename-port";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

import { needsCare, type Port, removePort } from "../lib/api.ts";
import { isNumbered } from "../lib/port-order.ts";
import { FIRE_RESULT_WORDS, formatShortTime, JOB_WORDS, KIND_WORDS } from "../lib/words.ts";

type Look = { tone: string; Icon: LucideIcon };

const BAD: Look = { tone: "font-medium text-destructive", Icon: CircleAlertIcon };
const QUIET: Look = { tone: "", Icon: CircleDashedIcon };
const GOOD: Look = { tone: "[&>svg]:text-success-text", Icon: CircleCheckIcon };
const WAITING: Look = { tone: "text-warning-text", Icon: CircleAlertIcon };

function lookOf(port: Port): Look {
  if (needsCare(port)) return BAD;
  const result = port.last?.result ?? null;
  if (result === null) return QUIET;
  return result === "fired" && port.last?.outdated !== true ? GOOD : WAITING;
}

const UNCLAIMED =
  "仕事を取らずに終わりました。Routine の指示文・環境・リポジトリを確かめてください";
const OUTDATED = "指示文が古い（貼り直しが必要）";

function fireText({ current, last }: Port): string {
  if (!current) return "鍵が替わったので、登録し直してください";
  if (last === null) return "まだ起動していません";
  const status = last.http_status === null ? "" : `（${last.http_status}）`;
  const result =
    last.result === null ? "結果なし" : (FIRE_RESULT_WORDS[last.result] ?? last.result);
  const job = JOB_WORDS[last.job] ?? last.job;
  const fired = `最後の起動: ${formatShortTime(last.called_at)}　${job}　${result}${status}`;
  if (last.claimed === false) return `${fired}　${UNCLAIMED}`;
  return last.outdated ? `${fired}　${OUTDATED}` : fired;
}

function LastFire({ port }: Readonly<{ port: Port }>) {
  const { tone, Icon } = lookOf(port);
  return (
    <p className={cn("flex gap-1.5 text-xs text-muted-foreground", tone)}>
      <Icon className="mt-px size-3.5 shrink-0" />
      {fireText(port)}
    </p>
  );
}

type Props = {
  account: string;
  port: Port;
  /** 並べて出す起動用 API の全部 */
  ports: readonly Port[];
  /** 名前を変えられるか。登録と同じく、本人の、今見ているリポジトリのものだけ */
  renamable?: boolean;
  /** 登録した人の見出しの下に出すときの、行に残す名前（無ければ空）。渡すと、ログイン名も行に出さない */
  ownLabel?: string;
};

export function PortRow({ account, port, ports, renamable = false, ownLabel }: Readonly<Props>) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const remove = useMutation({
    mutationFn: () => removePort(account, port),
    onSettled: async () => {
      setAsking(false);
      await queryClient.invalidateQueries({ queryKey: ["account", account] });
    },
  });
  const kind = KIND_WORDS[port.kind] ?? port.kind;
  const place = `${kind}・${port.slot + 1} 番め`;
  const name = ownLabel ?? (port.label === "" ? port.login : port.label);
  return (
    <li className="grid gap-2 border-t px-(--card-spacing) py-3">
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <div className="grid gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {name !== "" && <span className="mr-1 font-medium wrap-anywhere">{name}</span>}
              <Badge variant="outline">{kind}</Badge>
              {isNumbered(port, ports) && <Badge variant="outline">{port.slot + 1} 番め</Badge>}
            </div>
            <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
              {ownLabel === undefined && <span>{port.login}</span>}
              <span>トークン …{port.token_tail}</span>
            </p>
          </div>
          <LastFire port={port} />
        </div>
        {renamable && <RenamePort account={account} port={port} place={place} />}
        <Button
          variant="ghost"
          size="icon"
          className="size-10 text-muted-foreground sm:size-8"
          aria-label={`${port.login} の起動用 API（${place}）を消す`}
          onClick={() => setAsking(true)}
        >
          <Trash2Icon />
        </Button>
      </div>
      <ErrorNote error={remove.error} />
      {asking && (
        <ConfirmDialog
          title="起動用 API を消しますか？"
          description={`${port.repository} の、${port.login} の起動用 API（${place}）を消します。戻すには、URL とトークンの登録がもう一度要ります。`}
          action="消す"
          destructive
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
          onClose={() => setAsking(false)}
        />
      )}
    </li>
  );
}
