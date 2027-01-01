/**
 * 回の持ち主（人）を決める。だれの Routine に頼むかを、Issue ごとに決める。
 *
 * オーケストレーターが自分で札を付けたとき（リファインメントの完了で next:implement を写す）も、オーケストレーターは自動の書き込みを見分けないので、
 * その出来事の送り手（書き込みのトークンのアカウント）を付けた人として覚える。bot（`[bot]` で終わるアカウント）は持ち主にしない。
 */
import { LABELS, labelFlags } from "./labels.ts";

/**
 * assignee: 担当者のうち、人の 1 人め。mark: この出来事が、実装の札（next:implement）を付けたもの（付けて開いたものも）か。
 * どれもログイン名の形（login）のものだけ。bot は null にする。
 * assignees: 担当者の全員（bot も）。前の版の受け口が受け箱に入れた出来事には無い
 * change: 担当者を付けた・外した出来事の、その人。at: 番の出来事にならない出来事が GitHub で起きた時刻
 */
export type People = {
  sender: string | null;
  assignee: string | null;
  author: string | null;
  mark: boolean;
  assignees?: readonly string[];
  change?: { login: string; added: boolean };
  at?: number;
};

/**
 * 仕組みが担当者に入れた人と、書き始めた時刻。goneAt: 担当者から外れた時刻（付けた・外したの出来事は同じ秒に起き、順が入れ替わって
 * 届くので、その時刻までの出来事では、まだ仕組みの入れた人と読む）
 */
export type Placed = { login: string; at: number; goneAt?: number };

/** markedAt は GitHub で起きた時刻 */
export type OwnerRecord = {
  markedBy: string | null;
  markedAt: number | null;
  assignee: string | null;
  /** 担当者の全員（bot も）。null は、控える前の版が書いたきりか、全員の分からない出来事で書いた行 */
  assignees: readonly string[] | null;
  author: string | null;
  /** assignee・assignees・author を書いた出来事の時刻（古い出来事で書き直さない） */
  seenAt: number | null;
  /** 控えの無い担当者は、人が明示的に入れたものと読む。null は、控える前の版が書いたきりの行 */
  placed: readonly Placed[] | null;
};

type Owner = { login: string; source: "mark" | "assignee" | "author" };

export const EMPTY_OWNER: OwnerRecord = {
  markedBy: null,
  markedAt: null,
  assignee: null,
  assignees: null,
  author: null,
  seenAt: null,
  placed: [],
};

/** bot（`[bot]` 付き）は当たらない */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u;

export function login(v: unknown): string | null {
  return typeof v === "string" && LOGIN.test(v) ? v : null;
}

/** GitHub は大文字と小文字を区別しない */
export const loginKey = (name: string): string => name.toLowerCase();

export const listed = (list: readonly string[], name: string): boolean =>
  list.some((l) => loginKey(l) === loginKey(name));

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
const at = (v: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((cur, key) => obj(cur)?.[key], v);

/** 整えの札は、実装してよいという許しではないので数えない */
export const isMark = (name: unknown): boolean => name === LABELS.implement;

/** 今も担当者にいるはずの控え */
export const placedNow = (placed: OwnerRecord["placed"]): readonly Placed[] =>
  (placed ?? []).filter((p) => p.goneAt === undefined);

const isPlaced = (placed: OwnerRecord["placed"], name: string): boolean =>
  (placed ?? []).some((p) => loginKey(p.login) === loginKey(name));

export const humansOf = (logins: readonly unknown[]): string[] =>
  logins.map(login).filter((l): l is string => l !== null);

const assigneesOf = (rows: unknown): Pick<People, "assignees"> =>
  Array.isArray(rows)
    ? {
        assignees: rows
          .map((a) => at(a, "login"))
          .filter((l): l is string => typeof l === "string" && l !== ""),
      }
    : {};

const CHANGES: ReadonlyMap<unknown, boolean> = new Map([
  ["assigned", true],
  ["unassigned", false],
]);

function changeOf(payload: unknown): Pick<People, "change"> {
  const added = CHANGES.get(at(payload, "action"));
  const name = login(at(payload, "assignee", "login"));
  return added === undefined || name === null ? {} : { change: { login: name, added } };
}

export function peopleOf(event: string, payload: unknown): People | null {
  if (event !== "issues") return null;
  const issue = at(payload, "issue");
  if (obj(issue) === null) return null;
  const action = at(payload, "action");
  const assignees = at(issue, "assignees");
  const listing = Array.isArray(assignees) ? assignees : [at(issue, "assignee")];
  const raw = at(issue, "labels");
  const names = Array.isArray(raw) ? raw.map((l) => at(l, "name")) : [];
  const flags = labelFlags(names.filter((n): n is string => typeof n === "string"));
  const mark =
    (action === "labeled" && isMark(at(payload, "label", "name"))) ||
    (action === "opened" && flags.implement);
  return {
    sender: login(at(payload, "sender", "login")),
    assignee: humansOf(listing.map((a) => at(a, "login")))[0] ?? null,
    author: login(at(issue, "user", "login")),
    mark,
    ...assigneesOf(assignees),
    ...changeOf(payload),
  };
}

/** 付けた人の出来事が、覚えている札より新しいか（同じ時刻も） */
const newerMark = (record: OwnerRecord, time: number): boolean =>
  record.markedAt === null || time >= record.markedAt;

/** オーケストレーターが書き始めた時刻と、その書き込みの出来事の時刻の差の上限（GitHub の時刻は秒までで、時計もずれる） */
const OWN_WRITE_MS = 3 * 60_000;

/**
 * 人のアカウントのトークンで書くこともあるので、送り手の名前では自分の書き込みを見分けられず、書いた時刻に近い出来事を自分の
 * ものとする
 */
const ownWrite = (p: Placed, sender: string | null, time: number): boolean =>
  sender === null || time - p.at <= OWN_WRITE_MS;

/** 担当者を付けた・外した出来事の後の、その人の控え。人が入れ直したら null */
function changed(p: Placed, added: boolean, sender: string | null, time: number): Placed | null {
  if (added) return ownWrite(p, sender, time) ? p : null;
  return time < p.at ? p : { ...p, goneAt: time };
}

/** この出来事の後も残す控え */
function placedAfter(
  placed: readonly Placed[],
  { change, sender }: People,
  time: number,
): readonly Placed[] {
  const kept = placed.filter((p) => p.goneAt === undefined || time <= p.goneAt);
  if (change === undefined) return kept;
  return kept
    .map((p) =>
      loginKey(p.login) === loginKey(change.login) ? changed(p, change.added, sender, time) : p,
    )
    .filter((p) => p !== null);
}

/**
 * 担当者のうち、回の持ち主にする人。付け替えで前の人を外す前は、仕組みの入れた人が 2 人いるので、札を付けた人にする。
 * 人が入れた担当者が混じれば、人の 1 人めにする
 */
function leadOf(people: People, { markedBy, placed }: OwnerRecord): string | null {
  const humans = humansOf(people.assignees ?? [people.assignee]);
  const swapping =
    markedBy !== null && listed(humans, markedBy) && humans.every((l) => isPlaced(placed, l));
  return swapping ? markedBy : (humans[0] ?? null);
}

/**
 * time は GitHub で起きた時刻。古い出来事では書き直さない（作った人は、読めなければ前の値を残す）。
 */
export function noteOwner(record: OwnerRecord, people: People, time: number): OwnerRecord {
  let next = record;
  if (record.placed !== null) next = { ...next, placed: placedAfter(record.placed, people, time) };
  if (people.mark && people.sender !== null && newerMark(record, time)) {
    next = { ...next, markedBy: people.sender, markedAt: time };
  }
  if (record.seenAt === null || time >= record.seenAt) {
    next = { ...next, placed: next.placed ?? [] };
    next = {
      ...next,
      assignee: leadOf(people, next),
      assignees: people.assignees ?? null,
      author: people.author ?? next.author,
      seenAt: time,
    };
  }
  return next;
}

export function ownerOf(record: OwnerRecord | null): Owner | null {
  if (!record) return null;
  const mark = { login: record.markedBy, source: "mark" } as const;
  const assignee = { login: record.assignee, source: "assignee" } as const;
  // 前の版は担当者を替えた出来事を読まなかったので、その行の担当者は、札を付けた人に替える前のことがある
  const first = record.placed === null ? [mark, assignee] : [assignee, mark];
  return (
    [...first, { login: record.author, source: "author" } as const].find(
      (o): o is Owner => o.login !== null,
    ) ?? null
  );
}

/**
 * 担当者が空か。bot だけなら、空としない（人に替えも足しもしないので、待っても人の担当者は入らない）。台帳で見る
 * （assignees を読む間に届いた、新しい出来事を先にする）。台帳に全員が無ければ、読んだ assignees で補う
 */
export function unassigned(record: OwnerRecord | null, assignees: readonly string[]): boolean {
  const known = record?.assignees ?? null;
  if (known !== null) return known.length === 0;
  return (
    (record?.assignee ?? null) === null &&
    (assignees.length === 0 || humansOf(assignees).length > 0)
  );
}

/** 担当者を替えてよいか。空か、人の担当者がみな仕組みの入れた人のときだけ（bot だけなら替えない） */
export function replaceable(assignees: readonly string[], placed: OwnerRecord["placed"]): boolean {
  const humans = humansOf(assignees);
  if (humans.length === 0) return assignees.length === 0;
  return humans.every((l) => isPlaced(placed, l));
}

/**
 * 担当者でない人が実装の札を付けたら、担当者にするその人を返す。record は、この出来事を足す前の材料。
 * ownMarkAt: オーケストレーターが実装の札を書き始めた時刻。App のトークンを作れない間は人のアカウントで書くので、送り手の名前では
 * 見分けられず、時刻の近い札をオーケストレーターが付けたものとして替えない（人の札を読み違えても、担当者が前のまま残るだけ）
 */
export function handoffOf(
  record: OwnerRecord,
  people: People,
  time: number,
  ownMarkAt: number | null,
): string | null {
  const { sender, assignees } = people;
  if (!people.mark || sender === null || assignees === undefined) return null;
  if (!newerMark(record, time) || listed(assignees, sender)) return null;
  if (ownMarkAt !== null && Math.abs(time - ownMarkAt) <= OWN_WRITE_MS) return null;
  return replaceable(assignees, placedNow(record.placed)) ? sender : null;
}
