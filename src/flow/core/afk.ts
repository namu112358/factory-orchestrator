/** 人が離れている間（AFK）かどうか（docs/design/director.md の「人が離れている間（AFK）」） */
import { byCodeUnit } from "./order.ts";
import { humansOf, loginKey } from "./person.ts";

/** until: 終わりの予定（null は、終わったと伝えるまで続く）。endedAt: 終わったと伝えた時刻 */
export type Afk = { login: string; since: number; until: number | null; endedAt: number | null };

export type AfkView = Pick<Afk, "login" | "since" | "until">;

/** 鍵は loginKey */
export type AfkByLogin = ReadonlyMap<string, Afk>;

export const afkByLogin = (rows: readonly Afk[]): AfkByLogin =>
  new Map(rows.map((row) => [loginKey(row.login), row]));

export const isAfk = (row: Afk | undefined, now: number): boolean =>
  row !== undefined && row.endedAt === null && (row.until === null || now < row.until);

/** その Issue に AFK が効くか。assignees は担当者の全員（bot も）。null（全員が分からない）なら効かない */
export function afkApplies(
  assignees: readonly string[] | null,
  known: AfkByLogin,
  now: number,
): boolean {
  const humans = humansOf(assignees ?? []);
  return humans.length > 0 && humans.every((name) => isAfk(known.get(loginKey(name)), now));
}

/** 効いている AFK が切れる予定の時刻。1 人が戻れば切れるので、いちばん早いもの（予定が無ければ null） */
export function afkEndsAt(assignees: readonly string[] | null, known: AfkByLogin): number | null {
  const ends = humansOf(assignees ?? []).flatMap((name) => known.get(loginKey(name))?.until ?? []);
  return ends.length === 0 ? null : Math.min(...ends);
}

/** 効いている AFK の始まり。全員がそろって離れた時なので、いちばん遅いもの */
export const afkStartedAt = (assignees: readonly string[] | null, known: AfkByLogin): number =>
  Math.max(...humansOf(assignees ?? []).flatMap((name) => known.get(loginKey(name))?.since ?? []));

/** 担当者（重なってよい。bot も）のうち、今 AFK の人。名前の順 */
export function afkAmong(assignees: readonly string[], known: AfkByLogin, now: number): AfkView[] {
  const names = new Set(humansOf(assignees).map(loginKey));
  return [...names]
    .sort(byCodeUnit)
    .map((name) => known.get(name))
    .filter((row): row is Afk => isAfk(row, now))
    .map(({ login, since, until }) => ({ login: loginKey(login), since, until }));
}
