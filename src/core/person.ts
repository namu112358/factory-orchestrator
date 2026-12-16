/**
 * 回の持ち主（人）を決める（Issue #125。親の Issue #120 の A2）。だれの Routine に頼むかを、Issue ごとに決める。
 *
 * 決め方: 着手の札（implement:auto。リファインメントなら refine）を最後に付けた人。係が自分で付けたとき（リファインメントの完了で implement:auto を写す）は、
 * そのこだまを指揮が受け流す（core/echo.ts）ので、リファインメントを頼んだ人（refine を付けた人）が残る。札を付けた人が分からなければ
 * Issue の担当者（1 人め）、それも無ければ Issue を作った人。bot（`[bot]` で終わるアカウント）は持ち主にしない。
 *
 * GitHub も Cloudflare も読まない。受け口が出来事の本文から People を取り出し、指揮が台帳に覚えて、ownerOf で決める。
 */
import { LABELS, labelFlags, normalizeLabel } from "./labels.ts";

/**
 * Issue の出来事から読んだ人。sender: 出来事の送り手・assignee: 担当者の 1 人め・author: Issue を作った人。
 * mark: この出来事が、着手の札（implement:auto・refine）を付けたもの（付けて開いたものも）か。
 * どれもログイン名の形（core/person.ts の login）のものだけ。bot は null にする
 */
export type People = {
  sender: string | null;
  assignee: string | null;
  author: string | null;
  mark: boolean;
};

/** 台帳に覚える、Issue の持ち主の材料。markedBy・markedAt: 札を最後に付けた人とその時刻（GitHub で起きた時刻） */
export type OwnerRecord = {
  markedBy: string | null;
  markedAt: number | null;
  assignee: string | null;
  author: string | null;
  /** assignee・author を書いた出来事の時刻（古い出来事で書き直さない） */
  seenAt: number | null;
};

/** 持ち主と、どこから決めたか（mark: 札を付けた人・assignee: 担当者・author: 作った人） */
export type Owner = { login: string; source: "mark" | "assignee" | "author" };

export const EMPTY_OWNER: OwnerRecord = {
  markedBy: null,
  markedAt: null,
  assignee: null,
  author: null,
  seenAt: null,
};

/** GitHub のログイン名の形（英数字とハイフン。ハイフンで始まらない・終わらない。39 文字まで）。bot（`[bot]` 付き）は当たらない */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/** 人のログイン名として読めれば、その値（bot・形の合わない値は null） */
export function login(v: unknown): string | null {
  return typeof v === "string" && LOGIN.test(v) ? v : null;
}

/** ログイン名を比べる形（GitHub は大文字と小文字を区別しない） */
export const loginKey = (name: string): string => name.toLowerCase();

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
const at = (v: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((cur, key) => obj(cur)?.[key], v);

/** 札（implement:auto・refine。旧ラベル refine:auto も refine として読む）か */
const isMark = (name: unknown): boolean => {
  if (typeof name !== "string") return false;
  const n = normalizeLabel(name);
  return n === LABELS.auto || n === LABELS.refine;
};

/**
 * Issue の出来事（issues）から人を読む。ほかの出来事は null。
 * 札を付けた（labeled）か、札を付けて開いた（opened。付いているラベルに implement:auto か refine がある）ときに mark
 */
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
    (action === "opened" && (flags.auto || flags.refine));
  return {
    sender: login(at(payload, "sender", "login")),
    assignee: login(at(first, "login")),
    author: login(at(issue, "user", "login")),
    mark,
  };
}

/**
 * 出来事（GitHub で起きた時刻 time）の人を、台帳の材料に足す。こだま（係の書き込み）は、指揮が先に受け流すので、ここには来ない。
 * - 札を付けた出来事で、送り手が人なら、札を付けた人にする（前の札より古い出来事では書き直さない）。
 * - 担当者・作った人は、前に書いた出来事より古くなければ書き直す（作った人は、読めなければ前の値を残す）。
 */
export function noteOwner(record: OwnerRecord, people: People, time: number): OwnerRecord {
  let next = record;
  if (
    people.mark &&
    people.sender !== null &&
    (record.markedAt === null || time >= record.markedAt)
  ) {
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

/** 回の持ち主。札を付けた人 → 担当者 → 作った人の順。どれも分からなければ null */
export function ownerOf(record: OwnerRecord | null): Owner | null {
  if (!record) return null;
  if (record.markedBy !== null) return { login: record.markedBy, source: "mark" };
  if (record.assignee !== null) return { login: record.assignee, source: "assignee" };
  if (record.author !== null) return { login: record.author, source: "author" };
  return null;
}
