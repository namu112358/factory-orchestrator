import { CircleAlertIcon } from "lucide-react";

import { Alert, AlertTitle } from "@/components/ui/alert";

import { isUnreachable } from "../lib/api.ts";

export function ErrorNote({ error }: Readonly<{ error: Error | null }>) {
  if (error === null) return null;
  return (
    <Alert variant="destructive">
      <CircleAlertIcon />
      <AlertTitle>{error.message}</AlertTitle>
    </Alert>
  );
}

/** 読み込みの失敗。サーバーに届かないことは、画面の上に 1 つだけ出す（connection-note.tsx） */
export function QueryErrorNote({ error }: Readonly<{ error: Error | null }>) {
  return <ErrorNote error={isUnreachable(error) ? null : error} />;
}
