import { CircleAlertIcon } from "lucide-react";

import { Alert, AlertTitle } from "@/components/ui/alert";

export function ErrorNote({ error }: { error: Error | null }) {
  if (error === null) return null;
  return (
    <Alert variant="destructive">
      <CircleAlertIcon />
      <AlertTitle>{error.message}</AlertTitle>
    </Alert>
  );
}
