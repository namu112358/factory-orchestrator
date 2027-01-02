import type { RepositoryStatus } from "./status-api.ts";
import { formatShortTime } from "./words.ts";

/** 毎時の読み取りが 1 回抜けても出さない */
const STALE_MS = 2.5 * 60 * 60 * 1000;

/** 一覧を信じられない・何も始まらない故障。わざと止めた間（paused）は、故障と見せない */
export function troublesOf(status: RepositoryStatus, now: number): string[] {
  const { mode, read_at: readAt, stopped_until: until } = status;
  if (mode === "paused") return [];
  const unread = status.list_unread
    ? [
        `直近の毎時の読み取りで、開いている Issue を最後まで読めませんでした。${readAt === null ? "" : "下の一覧は前に読んだときのものです。"}`,
      ]
    : [];
  if (readAt === null) return unread;
  const stale = now - readAt > STALE_MS;
  // 開いたままの画面で、過ぎた時刻を出し続けない
  const stopped = until !== null && until > now;
  return [
    ...unread,
    ...(stale ? ["毎時の読み取りが止まっています。下の一覧は古い可能性があります。"] : []),
    ...(stopped
      ? [
          `見直しが止まっています（GitHub の読みの上限に近いか、届いたため）。${formatShortTime(until)} ごろに動き出す見込みです。`,
        ]
      : []),
  ];
}
