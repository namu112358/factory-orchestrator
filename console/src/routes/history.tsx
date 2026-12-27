import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";

import { AccountOnly } from "@/components/account-only";
import { QueryErrorNote } from "@/components/error-note";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";

import { type Mode, modesQuery } from "../lib/api.ts";
import { MODE_LOOK } from "../lib/mode.ts";
import { formatTime, MODE_WORDS } from "../lib/words.ts";

export const Route = createFileRoute("/history")({
  component: () => <AccountOnly>{(account) => <History account={account} />}</AccountOnly>,
});

const isMode = (mode: string): mode is Mode => Object.hasOwn(MODE_WORDS, mode);
const modeWord = (mode: string): string => (isMode(mode) ? MODE_WORDS[mode] : mode);

function History({ account }: Readonly<{ account: string }>) {
  const { data, error } = useQuery(modesQuery(account));
  if (data === undefined) return <QueryErrorNote error={error} />;
  if (data.changes.length === 0) {
    return <p className="text-muted-foreground">まだ切り替えていません。</p>;
  }
  return (
    <Card className="gap-0 py-0">
      <ul>
        {data.changes.map((change) => (
          <li
            key={`${change.repository} ${change.changed_at}`}
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 not-first:border-t"
          >
            <div className="min-w-0">
              <p className="font-medium wrap-anywhere">{change.repository}</p>
              <p className="text-xs text-muted-foreground">
                {formatTime(change.changed_at)}　{change.changed_by}
              </p>
            </div>
            <p className="flex items-center gap-1.5">
              <Badge variant="outline">{modeWord(change.from_mode)}</Badge>
              <ArrowRightIcon className="size-3.5" aria-label="から" />
              <Badge
                variant={isMode(change.to_mode) ? MODE_LOOK[change.to_mode].tone : "secondary"}
              >
                {modeWord(change.to_mode)}
              </Badge>
            </p>
          </li>
        ))}
      </ul>
    </Card>
  );
}
