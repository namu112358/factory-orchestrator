import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Trash2Icon } from "lucide-react";
import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote } from "@/components/error-note";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

import { type Port, removePort } from "../lib/api.ts";
import { formatTime, KIND_WORDS } from "../lib/words.ts";

function lastFire({ current, last }: Port): { text: string; bad: boolean } {
  if (!current) return { text: "鍵が替わったので、登録し直してください", bad: true };
  if (last === null) return { text: "登録してから、まだ起動していません", bad: false };
  const status = last.http_status === null ? "" : `（${last.http_status}）`;
  return {
    text: `最後の起動: ${formatTime(last.called_at)}　${last.result ?? "結果なし"}${status}`,
    bad: last.http_status !== null && last.http_status >= 400,
  };
}

export function PortRow({ account, port }: Readonly<{ account: string; port: Port }>) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const remove = useMutation({
    mutationFn: () => removePort(account, port),
    onSettled: async () => {
      setAsking(false);
      await queryClient.invalidateQueries({ queryKey: ["account", account] });
    },
  });
  const fire = lastFire(port);
  const kind = KIND_WORDS[port.kind] ?? port.kind;
  return (
    <li className="grid gap-2 border-t px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="grid min-w-0 flex-1 gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 font-medium">{port.label === "" ? port.login : port.label}</span>
            <Badge variant="outline">{kind}</Badge>
            <Badge variant="outline">{port.slot + 1} 番め</Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {port.login}　トークン …{port.token_tail}　更新 {formatTime(port.updated_at)}
          </p>
          <p className={fire.bad ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
            {fire.text}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-10 text-muted-foreground sm:size-8"
          aria-label={`${port.login} の起動先（${kind}・${port.slot + 1} 番め）を消す`}
          onClick={() => setAsking(true)}
        >
          <Trash2Icon />
        </Button>
      </div>
      <ErrorNote error={remove.error} />
      {asking && (
        <ConfirmDialog
          title="起動先を消しますか？"
          description={`${port.repository} の、${port.login} の起動先（${kind}・${port.slot + 1} 番め）を消します。戻すには、URL とトークンの登録がもう一度要ります。`}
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
