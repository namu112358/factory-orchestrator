import { usageDay } from "../d1/core/sql-usage.ts";
import type { D1Health } from "../d1/d1-health.ts";
import type { D1Status } from "./contract.ts";
import type { Outbox } from "./outbox.ts";

/** `GET /state` の `d1`。数は、聞かれたときだけ数える */
export function d1StatusOf(
  { health, outbox }: { health: D1Health; outbox: Outbox },
  outboxLimit: number,
  now: number,
): D1Status {
  const row = health.row();
  const counts = outbox.counts();
  return {
    failing: row?.failing === 1,
    since: row?.since ?? null,
    error: row?.error ?? null,
    ...counts,
    dead: outbox.deadCount(),
    ...health.pace(counts.pending, now),
    outboxLimit,
    dropped: outbox.dropsOf(usageDay(now)),
  };
}
