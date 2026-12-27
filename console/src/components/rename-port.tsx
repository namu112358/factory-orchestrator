import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PencilIcon } from "lucide-react";
import { type FormEvent, useState } from "react";

import { ErrorNote } from "@/components/error-note";
import { LabelField } from "@/components/label-field";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FieldGroup } from "@/components/ui/field";

import { type Port, renamePort } from "../lib/api.ts";

type Props = { account: string; port: Port; /** 何番めの、どの仕事のものか */ place: string };

/** 起動用 API の名前だけを変えるボタンと、そのダイアログ */
export function RenamePort({ account, port, place }: Readonly<Props>) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="size-10 text-muted-foreground sm:size-8"
        aria-label={`${port.login} の起動用 API（${place}）の名前を変える`}
        onClick={() => setOpen(true)}
      >
        <PencilIcon />
      </Button>
      {open && (
        <RenameDialog account={account} port={port} place={place} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

function RenameDialog({
  account,
  port,
  place,
  onClose,
}: Readonly<Props & { onClose: () => void }>) {
  const queryClient = useQueryClient();
  const rename = useMutation({
    mutationFn: (label: string) => renamePort(account, port, label),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["account", account] });
      onClose();
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const label = new FormData(event.currentTarget).get("label");
    rename.mutate(typeof label === "string" ? label.trim() : "");
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>起動用 API の名前を変える</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {port.repository}（{place}）　名前だけを変えます。URL とトークンは、登録したままです。
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} autoComplete="off">
          <FieldGroup>
            <LabelField initial={port.label} />
            <ErrorNote error={rename.error} />
            <Button type="submit" className="h-10 sm:h-8" disabled={rename.isPending}>
              {rename.isPending ? "変えています…" : "名前を変える"}
            </Button>
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  );
}
