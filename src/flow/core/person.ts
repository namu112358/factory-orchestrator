/**
 * 回の持ち主（人）を決める。だれの Routine に頼むかを、Issue ごとに決める。
 *
 * オーケストレーターが自分で札を付けたとき（リファインメントの完了で next:implement を写す）も、オーケストレーターは自動の書き込みを見分けないので、
 * その出来事の送り手（書き込みのトークンのアカウント）を付けた人として覚える。bot（`[bot]` で終わるアカウント）は持ち主にしない。
 */
import { LABELS, labelFlags } from "./labels.ts";

/**
 * assignee: 担当者の 1 人め。mark: この出来事が、着手の札を付けたもの（付けて開いたものも）か。
 * どれもログイン名の形（login）のものだけ。bot は null にする。
 * assignees: 担当者の全員（bot も）。前の版の受け口が受け箱に入れた出来事には無い
 */
export type People = {
  sender: string | null;
  assignee: string | null;
  author: string | null;
  mark: boolean;
  assignees?: readonly string[];
};

/** markedAt は GitHub で起きた時刻 */
export type OwnerRecord = {
  markedBy: string | null;
  markedAt: number | null;
  assignee: string | null;
  author: string | null;
  /** assignee・author を書いた出来事の時刻（古い出来事で書き直さない） */
  seenAt: number | null;
};

export type Owner = { login: string; source: "mark" | "assignee" | "author" };

export const EMPTY_OWNER: OwnerRecord = {
  markedBy: null,
  markedAt: null,
  assignee: null,
  author: null,
  seenAt: null,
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

export const isMark = (name: unknown): boolean =>
  name === LABELS.implement || name === LABELS.refine;

const assigneesOf = (rows: unknown): Pick<People, "assignees"> =>
  Array.isArray(rows)
    ? {
        assignees: rows
          .map((a) => at(a, "login"))
          .filter((l): l is string => typeof l === "string" && l !== ""),
      }
    : {};

export function peopleOf(event: string, payload: unknown): People | null {
  if (event !== "issues") return null;
  const issue = at(payload, "issue");
  if (obj(issue) === null) return null;
  const action = at(payload, "action");
  const assignees = at(issue, "assignees");
  const first = Array.isArray(assignees) ? assignees[0] : at(issue, "assignee");
  const raw = at(issue, "labels");
  const names = Array.isArray(raw) ? raw.map((l) => at(l, "name")) : [];
  const flags = labelFlags(names.filter((n): n is string => typeof n === "string"));
  const mark =
    (action === "labeled" && isMark(at(payload, "label", "name"))) ||
    (action === "opened" && (flags.implement || flags.refine));
  return {
    sender: login(at(payload, "sender", "login")),
    assignee: login(at(first, "login")),
    author: login(at(issue, "user", "login")),
    mark,
    ...assigneesOf(assignees),
  };
}

/** 付けた人の出来事が、覚えている札より新しいか（同じ時刻も） */
const newerMark = (record: OwnerRecord, time: number): boolean =>
  record.markedAt === null || time >= record.markedAt;

/**
 * time は GitHub で起きた時刻。古い出来事では書き直さない（作った人は、読めなければ前の値を残す）。
 */
export function noteOwner(record: OwnerRecord, people: People, time: number): OwnerRecord {
  let next = record;
  if (people.mark && people.sender !== null && newerMark(record, time)) {
    next = { ...next, markedBy: people.sender, markedAt: time };
  }
  if (record.seenAt === null || time >= record.seenAt) {
    next = {
      ...next,
      assignee: people.assignee,
      author: people.author ?? next.author,
      seenAt: time,
    };
  }
  return next;
}

export function ownerOf(record: OwnerRecord | null): Owner | null {
  if (!record) return null;
  if (record.markedBy !== null) return { login: record.markedBy, source: "mark" };
  if (record.assignee !== null) return { login: record.assignee, source: "assignee" };
  if (record.author !== null) return { login: record.author, source: "author" };
  return null;
}

/** from: 外してよい担当者（札を付けた時の担当者と、その前に札を付けた人） */
export type Handoff = { login: string; from: string[] };

/** オーケストレーターが着手の札を書き始めた時刻と、その札の出来事の時刻の差の上限（GitHub の時刻は秒までで、時計もずれる） */
const OWN_MARK_MS = 3 * 60_000;

/**
 * 担当者でない人が着手の札を付けたら、担当者をその人に替える頼みを返す。record は、この出来事を足す前の材料。
 * ownMarkAt: オーケストレーターが着手の札を書き始めた時刻。App のトークンを作れない間は人のアカウントで書くので、送り手の名前では
 * 見分けられず、時刻の近い札をオーケストレーターが付けたものとして替えない（人の札を読み違えても、担当者が前のまま残るだけ）
 */
export function handoffOf(
  record: OwnerRecord,
  people: People,
  time: number,
  ownMarkAt: number | null,
): Handoff | null {
  const { sender, assignees } = people;
  if (!people.mark || sender === null || assignees === undefined) return null;
  if (!newerMark(record, time) || listed(assignees, sender)) return null;
  if (ownMarkAt !== null && Math.abs(time - ownMarkAt) <= OWN_MARK_MS) return null;
  // 続けて別の人が付けると、前の人への付け替えが終わる前の担当者が載って届くので、前の人も外してよい
  const before = record.markedBy;
  const from = before === null || listed(assignees, before) ? assignees : [...assignees, before];
  return { login: sender, from: [...from] };
}
