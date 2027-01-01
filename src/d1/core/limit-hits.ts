/** 書き込みの上限に当たった日の記録（オーケストレーターの表 outbox_drops）を、控えに入れる形にする */
import type { LimitHit } from "../../flow/core/issue-snapshot.ts";

/** 表 outbox_drops の 1 日分。*_at は、その日に最初に当たった時刻（当たっていないか、列を足す前の日なら null） */
export type LimitDay = {
  day: string;
  over_limit: number;
  throttled: number;
  over_limit_at: number | null;
  throttled_at: number | null;
  paced_at: number | null;
};

/** 絞っている間は数えも書かないが、書かなかった数えは dropped に入らない（数えていないので分からない） */
export function limitHitsOf(days: readonly LimitDay[]): LimitHit[] {
  return days.flatMap((d) => {
    const hits: LimitHit[] = [
      {
        day: d.day,
        limit: "throttle",
        at: d.throttled_at,
        effect: "dropped",
        targets: ["fine-records", "sql-usage"],
        dropped: d.throttled,
      },
      {
        day: d.day,
        limit: "outbox",
        at: d.over_limit_at,
        effect: "dropped",
        targets: ["fine-records"],
        dropped: d.over_limit,
      },
      {
        day: d.day,
        limit: "pace",
        at: d.paced_at,
        effect: "delayed",
        targets: ["d1-writes"],
        dropped: 0,
      },
    ];
    return hits.filter((hit) => hit.at !== null || hit.dropped > 0);
  });
}
