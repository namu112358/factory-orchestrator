import * as v from "valibot";

import { usageAlerts } from "../../d1/core/sql-usage.ts";
import {
  backoffSeconds,
  DEFAULT_RETRY_AFTER_SECONDS,
  retryAfterSeconds,
} from "../../dispatch/core/dispatch.ts";
import type { Limits } from "../../dispatch/core/ports.ts";
import { occupiesSlot, type Owners, slotKindOf } from "../../dispatch/core/slot.ts";
import { SLACK_DEF } from "../../flow/core/flow.ts";
import { loginKey } from "../../flow/core/person.ts";
import { APPROVAL_REMIND_MS, HUMAN_REMIND_MS } from "../../flow/core/rules.ts";
import {
  finiteNumber,
  intAtLeast,
  nonEmptyText,
  positiveInt,
  record,
} from "../../flow/core/schema.ts";
import { HUMAN_REASONS, type HumanReason, type IssueState } from "../../flow/core/types.ts";
import { DeployNoticeSchema } from "./deploy-notice.ts";
import { boldLine, cutMrkdwn, escapeSlack, inlineMrkdwn, toMrkdwn } from "./mrkdwn.ts";
import { parseQuestionDoc } from "./questions.ts";
import { type ActionButton, actionButtons, type DmInput } from "./slack-action.ts";

/**
 * 文面には、Issue の番号・題・人の番の理由・Issue と PR の URL だけを入れる（本文・コードは入れない）。DM の URL はリンクのボタンに置く。
 * 例外は、答え待ちの人の番の DM と再通知に出す問いの文（送るときに GitHub から読み、D1・オーケストレーターには残さない）。
 */

const fromFlow = (pick: (r: HumanReason) => string): Record<HumanReason, string> =>
  Object.fromEntries(HUMAN_REASONS.map((r) => [r, pick(r)])) as Record<HumanReason, string>;

export const REASON_TEXT = fromFlow((r) => SLACK_DEF[r].text);

export const ACTION_TEXT = fromFlow((r) => SLACK_DEF[r].action);

const SLACK_USER = /^[UW][A-Z0-9]{2,}$/u;
const SLACK_CHANNEL = /^[CG][A-Z0-9]{2,}$/u;

/** 変数 SLACK_USERS（例: `{"octocat":"U0123ABCD"}`）。形の合わない組・読めない JSON は捨てる */
export function parseSlackUsers(text: string | undefined): Map<string, string> {
  const users = new Map<string, string>();
  if (!text) return users;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return users;
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return users;
  for (const [login, id] of Object.entries(json)) {
    if (login.length > 0 && typeof id === "string" && SLACK_USER.test(id)) {
      users.set(login.toLowerCase(), id);
    }
  }
  return users;
}

/** 誤りのときは、対応の無い人と分けて記録する（設定を直す手がかり） */
export function slackUsersBroken(text: string | undefined): boolean {
  if (!text) return false;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return true;
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return true;
  return Object.entries(json).some(
    ([login, id]) => login.length === 0 || typeof id !== "string" || !SLACK_USER.test(id),
  );
}

export function digestChannel(text: string | undefined): string | null {
  const value = text?.trim() ?? "";
  return SLACK_CHANNEL.test(value) ? value : null;
}

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | null =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : null;
const pos = (x: unknown): number | null =>
  typeof x === "number" && Number.isSafeInteger(x) && x > 0 ? x : null;

const MAX_TITLE = 100;

/** people: 担当者（いなければ作った人）のログイン名。本文は読まない。 */
export type IssueMeta = { issue: number; title: string; people: string[]; open: boolean };

/** `GET /repos/{owner}/{repo}/issues/{n}` の答え・一覧の 1 行を読む。PR・形の合わない行は null */
export function issueMeta(json: unknown): IssueMeta | null {
  const r = obj(json);
  const issue = pos(r?.["number"]);
  if (r === null || issue === null || r["pull_request"] !== undefined) return null;
  const login = (u: unknown) => {
    const name = obj(u)?.["login"];
    return typeof name === "string" && name.length > 0 ? name : null;
  };
  const assignees = Array.isArray(r["assignees"])
    ? r["assignees"].flatMap((a) => login(a) ?? [])
    : [];
  const author = login(r["user"]);
  const people = assignees.length > 0 ? [...new Set(assignees)] : author ? [author] : [];
  const title = typeof r["title"] === "string" ? r["title"] : "";
  return { issue, title, people, open: r["state"] !== "closed" };
}

export function issueMetas(json: unknown): IssueMeta[] {
  return Array.isArray(json) ? json.flatMap((row) => issueMeta(row) ?? []) : [];
}

const shortTitle = (title: string): string => {
  const one = title.replaceAll(/\s+/gu, " ").trim();
  return escapeSlack(one.length > MAX_TITLE ? `${one.slice(0, MAX_TITLE)}…` : one);
};

const issueUrl = (repository: string, issue: number): string =>
  `https://github.com/${repository}/issues/${issue}`;
const pullUrl = (repository: string, pr: number): string =>
  `https://github.com/${repository}/pull/${pr}`;

export const APPROVAL_DM_LINE = `Approve を待っています（Ready から ${APPROVAL_REMIND_MS / 3_600_000} 時間、動きがありません）`;

const humanRemindLine = (reason: HumanReason): string =>
  `人の番のまま ${HUMAN_REMIND_MS / 3_600_000} 時間たちました（${REASON_TEXT[reason]}）`;

const actionLine = (reason: HumanReason): string => `すること: ${ACTION_TEXT[reason]}`;

const reasonLine = (input: DmInput): string =>
  input.reason === "approval"
    ? APPROVAL_DM_LINE
    : input.remind
      ? humanRemindLine(input.reason)
      : `人の番です（${REASON_TEXT[input.reason]}）`;

/** 通知と、ブロックを出せない所に出る文。URL はブロックのボタンに置く */
export function dmText(input: DmInput): string {
  return [
    `#${input.issue} ${shortTitle(input.title)}`,
    reasonLine(input),
    actionLine(input.reason),
  ].join("\n");
}

type LinkButton = {
  type: "button";
  text: { type: "plain_text"; text: string };
  url: string;
};

type Mrkdwn = { type: "mrkdwn"; text: string };

export type DmBlock =
  | { type: "section"; text: Mrkdwn }
  | { type: "context"; elements: [Mrkdwn] }
  | { type: "divider" }
  | { type: "actions"; elements: (LinkButton | ActionButton)[] };

const linkButton = (text: string, url: string): LinkButton => ({
  type: "button",
  text: { type: "plain_text", text },
  url,
});

const sectionBlock = (text: string): DmBlock => ({
  type: "section",
  text: { type: "mrkdwn", text },
});
const contextBlock = (text: string): DmBlock => ({
  type: "context",
  elements: [{ type: "mrkdwn", text }],
});
const DIVIDER: DmBlock = { type: "divider" };

/** 人の番の初めの DM の理由（再通知・Approve 待ちは dmText の 2 行めと同じ文） */
const contextLine = (input: DmInput): string =>
  input.reason !== "approval" && !input.remind
    ? `🙋 人の番 ・ ${REASON_TEXT[input.reason]}`
    : reasonLine(input);

/**
 * 並びは 題・理由・divider・（問い・divider）・すること・ボタン。題の番号は Issue へのリンク（通知の文ではリンクの記号が
 * そのまま見えうるので、ブロックだけ）。リンクのボタンは押しても Worker に届かない（URL を開くだけ）
 */
export function dmBlocks(input: DmInput): DmBlock[] {
  const buttons: (LinkButton | ActionButton)[] = [
    ...actionButtons(input),
    linkButton("Issue を開く", issueUrl(input.repository, input.issue)),
  ];
  if (input.pr !== null) buttons.push(linkButton("PR を開く", pullUrl(input.repository, input.pr)));
  const questions = input.question === undefined ? [] : questionSections(input.question);
  return [
    sectionBlock(
      `*<${issueUrl(input.repository, input.issue)}|#${input.issue}> ${shortTitle(input.title)}*`,
    ),
    contextBlock(contextLine(input)),
    DIVIDER,
    ...questions.map(sectionBlock),
    ...(questions.length > 0 ? [DIVIDER] : []),
    contextBlock(actionLine(input.reason)),
    { type: "actions", elements: buttons },
  ];
}

/** Slack の section の文の上限 */
export const MAX_SECTION_TEXT = 3000;

/** 1 つのメッセージのブロックの上限から、問いの外のブロック（題・理由・divider 2 つ・すること・ボタン）を引いた数 */
export const MAX_QUESTION_SECTIONS = 50 - 6;

export const QUESTION_MORE = "\n…（続きは Issue）";

const questionSection = (q: { number: number; text: string; choices: string[]; notes: string }) =>
  [
    boldLine(`${q.number}. ${q.text}`),
    ...q.choices.map((c) => `• ${inlineMrkdwn(c)}`),
    ...(toMrkdwn(q.notes) === "" ? [] : ["", toMrkdwn(q.notes)]),
  ].join("\n");

/**
 * 問いのコメントを、DM の section の文の並びにする。決まった形なら前置きと問いごとに 1 つ、合わなければ全体で 1 つ。
 * どの文も MAX_SECTION_TEXT 字、数は MAX_QUESTION_SECTIONS までで、入りきらなければ「続きは Issue」で終える。出す文が無ければ空
 */
export function questionSections(body: string): string[] {
  const doc = parseQuestionDoc(body);
  const texts = (
    doc === null ? [toMrkdwn(body)] : [toMrkdwn(doc.preface), ...doc.questions.map(questionSection)]
  ).filter((t) => t !== "");
  const out: string[] = [];
  for (const [index, text] of texts.entries()) {
    const last = index === MAX_QUESTION_SECTIONS - 1 && texts.length > MAX_QUESTION_SECTIONS;
    if (!last && text.length <= MAX_SECTION_TEXT) {
      out.push(text);
      continue;
    }
    out.push(cutMrkdwn(text, MAX_SECTION_TEXT, QUESTION_MORE));
    break;
  }
  return out;
}

/**
 * `GET /repos/{owner}/{repo}/issues/comments/{id}` の答えから文を読む。`issue_url` がそのリポジトリのその Issue でなければ
 * null（別の Issue・PR・リポジトリのコメントを出さない）。リポジトリの名前は大文字と小文字を区別しない
 */
export function commentBody(json: unknown, repository: string, issue: number): string | null {
  const r = obj(json);
  const url = r?.["issue_url"];
  const body = r?.["body"];
  if (typeof url !== "string" || typeof body !== "string") return null;
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  return path.toLowerCase() === `/repos/${repository}/issues/${issue}`.toLowerCase() ? body : null;
}

/** Slack の日時の書き方で、読む人の時間帯で出す（読めない所では UTC の時刻を出す） */
export function restDmText(input: { until: number }): string {
  const iso = new Date(input.until).toISOString();
  const seconds = Math.floor(input.until / 1000);
  return [
    "起動の口のアカウントが、どれも使用量の上限で休みになりました。休みが解けるまで、起動を待たせます。",
    `いちばん早く休みが解ける時刻: <!date^${seconds}^{date_num} {time}|${iso}>`,
  ].join("\n");
}

export function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 時間`;
  return `${Math.floor(hours / 24)} 日`;
}

/** since: 人の番に入った時刻 */
export type HumanEntry = { issue: number; reason: HumanReason; since: number };

/** pr: Ready にした PR（分からなければ null）・since: Approve 待ちに入った時刻 */
export type ApprovalEntry = { issue: number; pr: number | null; since: number };

const count = intAtLeast(0);

const groupOf = <S extends v.GenericSchema>(item: S) =>
  record({
    login: nonEmptyText(),
    total: positiveInt,
    items: v.pipe(v.array(item), v.minLength(1)),
  });

const DigestItemSchema = record({
  issue: positiveInt,
  title: v.string(),
  reason: v.picklist(HUMAN_REASONS),
  since: finiteNumber,
});

/**
 * items: 古い順に MAX_DIGEST_ITEMS 件まで（キューの 1 通の大きさを抑えるため、出さない分は持たない）
 */
const DigestGroupSchema = groupOf(DigestItemSchema);

const ApprovalItemSchema = record({
  issue: positiveInt,
  title: v.string(),
  pr: v.nullable(positiveInt),
  since: finiteNumber,
});

const ApprovalGroupSchema = groupOf(ApprovalItemSchema);

/** 超えた分は件数だけ */
export const MAX_DIGEST_ITEMS = 20;

const SlotUseSchema = record({ used: count, limit: positiveInt });

const OwnerSlotsSchema = record({
  login: v.nullable(nonEmptyText()),
  used: count,
  limit: positiveInt,
  refine: v.optional(SlotUseSchema),
});

/**
 * login: 持ち主の分からない Issue は null にまとめる・used と limit: リファインメントの枠を分けて数えるときは実装の枠・
 * refine: 分けて数えるときだけ
 */
type OwnerSlots = v.InferOutput<typeof OwnerSlotsSchema>;

const QueueStatsSchema = record({
  working: count,
  waiting: count,
  oldestWaitingSince: v.nullable(finiteNumber),
  owners: v.array(OwnerSlotsSchema),
  total: v.nullable(positiveInt),
  overlapped: v.optional(v.array(positiveInt)),
});

/**
 * working: 作業中の本数（AI の番と、Approve 待ちでない外の番。着手の関門の枠と同じ数え方）・
 * owners: ログイン名の順。持ち主の分からないものは最後・total: WIP_LIMIT_TOTAL（無ければ null）・
 * overlapped: 触るファイルが重なって着手を止めている待ちの Issue（無ければ欄を持たない）
 */
export type QueueStats = v.InferOutput<typeof QueueStatsSchema>;

/**
 * 作業中・持ち主・枠の種類の数え方は、着手の関門（core/gate.ts）と同じ（作業中の Issue は回の持ち主・待ちの Issue は
 * 今の持ち主。ログイン名の大文字と小文字は区別しない）
 */
export function queueStats(
  states: readonly IssueState[],
  owners: Owners,
  limits: Limits,
): QueueStats {
  const split = limits.refinePerOwner !== undefined;
  const byOwner = new Map<string, OwnerSlots>();
  let working = 0;
  for (const state of states.filter(occupiesSlot)) {
    working++;
    const login = owners.get(state.issue) ?? null;
    const key = login === null ? "" : loginKey(login);
    const slots: OwnerSlots = byOwner.get(key) ?? {
      login,
      used: 0,
      limit: limits.perOwner,
      ...(split ? { refine: { used: 0, limit: limits.refinePerOwner ?? 0 } } : {}),
    };
    if (slots.refine && slotKindOf(state) === "refine") slots.refine.used++;
    else slots.used++;
    byOwner.set(key, slots);
  }
  const waits = states.filter((s) => s.turn === "waiting");
  const since = waits.flatMap((s) => (s.waitingSince === null ? [] : [s.waitingSince]));
  return {
    working,
    waiting: waits.length,
    oldestWaitingSince: since.length > 0 ? Math.min(...since) : null,
    owners: [...byOwner.entries()]
      .toSorted(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a < b ? -1 : a > b ? 1 : 0))
      .map(([, slots]) => slots),
    total: limits.total,
  };
}

/** ミリ秒。待ちが無い・待ち始めが分からなければ null */
export function longestWait(q: QueueStats, now: number): number | null {
  return q.waiting > 0 && q.oldestWaitingSince !== null
    ? Math.max(0, now - q.oldestWaitingSince)
    : null;
}

/** 例: `作業中 3 本（枠 alice 2/3・bob 1/3・全体 3/10）・待ち 2 本（最長 1 時間・重なりで止めている #12）` */
export function queueLine(q: QueueStats, now: number): string | null {
  if (q.working === 0 && q.waiting === 0) return null;
  const owner = (o: OwnerSlots) => {
    const who = o.login === null ? "持ち主なし" : escapeSlack(o.login);
    return o.refine
      ? `${who} 実装 ${o.used}/${o.limit} リファインメント ${o.refine.used}/${o.refine.limit}`
      : `${who} ${o.used}/${o.limit}`;
  };
  const slots = [
    ...q.owners.map(owner),
    ...(q.total === null ? [] : [`全体 ${q.working}/${q.total}`]),
  ];
  const wait = longestWait(q, now);
  const notes = [
    ...(wait === null ? [] : [`最長 ${formatAge(wait)}`]),
    ...(q.overlapped && q.overlapped.length > 0
      ? [`重なりで止めている ${q.overlapped.map((n) => `#${n}`).join(" ")}`]
      : []),
  ];
  return (
    `作業中 ${q.working} 本${q.working > 0 && slots.length > 0 ? `（枠 ${slots.join("・")}）` : ""}` +
    `・待ち ${q.waiting} 本${notes.length === 0 ? "" : `（${notes.join("・")}）`}`
  );
}

const SqlUsageSchema = record({
  day: v.string(),
  rowsRead: count,
  rowsWritten: count,
  readLimit: finiteNumber,
  writtenLimit: finiteNumber,
  readRatio: v.nullable(finiteNumber),
  writtenRatio: v.nullable(finiteNumber),
  alertRatio: finiteNumber,
});

export type SqlUsage = v.InferOutput<typeof SqlUsageSchema>;

const DIGEST_ENTRIES = {
  count,
  groups: v.array(DigestGroupSchema),
  approvals: v.optional(record({ count, groups: v.array(ApprovalGroupSchema) })),
  queue: v.optional(QueueStatsSchema),
  sqlUsage: v.optional(SqlUsageSchema),
};

const DigestSchema = record(DIGEST_ENTRIES);

/**
 * count: 人の番で入れた Issue の件数（何人に入っていても 1 件）。
 * approvals・queue・sqlUsage は、この形より前にキューに積んだまとめには無い（sqlUsage は読めなかったときも無い）
 */
export type Digest = v.InferOutput<typeof DigestSchema>;

const GROUPED = new Intl.NumberFormat("en-US");

/** 85000 → `85,000` */
const grouped = (n: number): string => GROUPED.format(Math.round(n));

/** 例 `オーケストレーターの SQLite: 今日の書きの行が上限の 85%（85,000 / 100,000）`。しきい値を超えていなければ null */
export function sqlUsageLine(u: SqlUsage): string | null {
  const alerts = usageAlerts(u, u.alertRatio);
  if (alerts.length === 0) return null;
  const parts = alerts.map(
    (a) =>
      `${a.kind === "read" ? "読み" : "書き"}の行が上限の ${Math.floor(a.ratio * 100)}%` +
      `（${grouped(a.rows)} / ${grouped(a.limit)}）`,
  );
  return `オーケストレーターの SQLite: 今日の${parts.join("・")}`;
}

type Entry = { issue: number; since: number };
type Group<T> = { login: string; total: number; items: T[] };

/**
 * 一覧を、開いている Issue の姿の対応する人ごとにまとめる。開いている一覧に無い Issue・対応する人のいない Issue は入れない。
 * 人の中は古い順（同じなら番号の小さい順）、人の並びは、いちばん古い Issue の順（同じならログイン名の順）
 */
function byPeople<E extends Entry, T extends Entry>(
  entries: readonly E[],
  metas: readonly IssueMeta[],
  item: (entry: E, meta: IssueMeta) => T,
): { count: number; groups: Group<T>[] } {
  const byIssue = new Map(metas.filter((m) => m.open).map((m) => [m.issue, m] as const));
  /** 人の行は項目を入れるときに作るので、items は空にならない */
  const groups = new Map<string, { login: string; items: [T, ...T[]] }>();
  const issues = new Set<number>();
  for (const entry of entries) {
    const meta = byIssue.get(entry.issue);
    if (!meta) continue;
    for (const login of meta.people) {
      const key = login.toLowerCase();
      const added = item(entry, meta);
      const group = groups.get(key);
      if (group) group.items.push(added);
      else groups.set(key, { login, items: [added] });
      issues.add(entry.issue);
    }
  }
  const older = (a: T, b: T) => a.since - b.since || a.issue - b.issue;
  const list = [...groups.values()];
  for (const g of list) g.items.sort(older);
  list.sort(
    (a, b) => older(a.items[0], b.items[0]) || (a.login < b.login ? -1 : a.login > b.login ? 1 : 0),
  );
  return {
    count: issues.size,
    groups: list.map((g) => ({
      login: g.login,
      total: g.items.length,
      items: g.items.slice(0, MAX_DIGEST_ITEMS),
    })),
  };
}

/** 開いている一覧に無い Issue（閉じた・読めなかった）は入れない。担当者が何人もいれば、それぞれの人に入れる。 */
export function digest(
  entries: readonly HumanEntry[],
  metas: readonly IssueMeta[],
  approvals: readonly ApprovalEntry[] = [],
  queue?: QueueStats,
  sqlUsage?: SqlUsage,
): Digest {
  const title = (meta: IssueMeta) => meta.title.slice(0, MAX_TITLE + 1);
  const human = byPeople(entries, metas, (e, meta) => ({ ...e, title: title(meta) }));
  const approval = byPeople(approvals, metas, (e, meta) => ({ ...e, title: title(meta) }));
  return {
    ...human,
    approvals: approval,
    ...(queue ? { queue } : {}),
    ...(sqlUsage ? { sqlUsage } : {}),
  };
}

/** 同じ Issue が人の番と Approve 待ちの両方に入ることは無い */
export function digestCount(d: Digest): number {
  return d.count + (d.approvals?.count ?? 0);
}

/** 作業中の本数だけがあるときは送らない */
export function digestWanted(d: Digest): boolean {
  return digestCount(d) > 0 || (d.queue?.waiting ?? 0) > 0;
}

/** now はまとめを作った時刻 */
export function digestText(
  d: Digest,
  users: ReadonlyMap<string, string>,
  repository: string,
  now: number,
): string {
  const lines: string[] = [];
  const queue = d.queue ? queueLine(d.queue, now) : null;
  if (queue !== null) lines.push(queue);
  const usage = d.sqlUsage ? sqlUsageLine(d.sqlUsage) : null;
  if (usage !== null) lines.push(usage);
  const section = <T extends Entry & { title: string }>(
    heading: string,
    total: number,
    groups: readonly Group<T>[],
    detail: (item: T) => string,
  ) => {
    if (total === 0) return;
    if (lines.length > 0) lines.push("");
    lines.push(`${heading}（${total} 件）`);
    for (const g of groups) {
      const id = users.get(g.login.toLowerCase());
      const who = id ? `<@${id}>` : escapeSlack(g.login);
      lines.push("", `${who}（${g.total} 件）`);
      for (const item of g.items) {
        lines.push(
          `• <${issueUrl(repository, item.issue)}|#${item.issue}> ${shortTitle(item.title)}` +
            `（${detail(item)}・${formatAge(now - item.since)}）`,
        );
      }
      if (g.total > g.items.length) lines.push(`• ほか ${g.total - g.items.length} 件`);
    }
  };
  section("人の番の Issue", d.count, d.groups, (item) => REASON_TEXT[item.reason]);
  section("Approve を待っている PR", d.approvals?.count ?? 0, d.approvals?.groups ?? [], (item) =>
    item.pr === null ? "PR" : `<${pullUrl(repository, item.pr)}|PR #${item.pr}>`,
  );
  return lines.join("\n");
}

const DmNoticeSchema = record({
  kind: v.literal("dm"),
  id: nonEmptyText(),
  issue: positiveInt,
  reason: v.picklist(HUMAN_REASONS),
  pr: v.nullable(positiveInt),
  remind: v.optional(v.literal(true)),
  /** 理由が answer のときだけ。問いを書いたコメントの番号（文は持たない） */
  commentId: v.optional(positiveInt),
});

const DigestNoticeSchema = v.pipe(
  record({ kind: v.literal("digest"), id: nonEmptyText(), at: finiteNumber, ...DIGEST_ENTRIES }),
  v.check((d) => d.count + (d.approvals?.count ?? 0) + (d.queue?.waiting ?? 0) > 0),
);

const RestNoticeSchema = record({
  kind: v.literal("rest"),
  id: nonEmptyText(),
  owner: v.nullable(nonEmptyText()),
  until: finiteNumber,
});

const SlackNoticeSchema = v.union([
  DmNoticeSchema,
  DigestNoticeSchema,
  RestNoticeSchema,
  DeployNoticeSchema,
]);

/**
 * Slack の知らせのキュー（routines-metrics-slack）の中身。
 * dm: id はオーケストレーターが入りごとに付ける（配り直しでも同じ）。Approve 待ちが APPROVAL_REMIND_MS 動かないときの知らせも dm
 *   （reason は approval。id は Approve 待ちの入りごと）。remind: 人待ちが HUMAN_REMIND_MS 続いたときの再通知
 *   （id は入りの id に `:remind` を付けたもの）。
 * digest: id は時間帯で決まる。
 * deploy: 配った後に失敗が増えた知らせ（deploy-notice.ts）。
 */
export type DmNotice = v.InferOutput<typeof DmNoticeSchema>;
export type DigestNotice = v.InferOutput<typeof DigestNoticeSchema>;
/**
 * 持ち主の口のアカウントがどれも使用量の上限で休みになった知らせ。id は core/account-rest.ts の restNoticeId（休みが続く間は同じ）。
 * owner: 小文字のログイン名（既定の口は null）・until: いちばん早く休みが解ける時刻
 */
export type RestNotice = v.InferOutput<typeof RestNoticeSchema>;
export type SlackNotice = v.InferOutput<typeof SlackNoticeSchema>;

/** 1 通めと別の ID にする */
const REMIND_SUFFIX = ":remind";

export const remindId = (id: string): string => `${id}${REMIND_SUFFIX}`;

export const entryIdOf = (id: string): string =>
  id.endsWith(REMIND_SUFFIX) ? id.slice(0, -REMIND_SUFFIX.length) : id;

/** 時間帯ごとに 1 つ（同じ時間帯に 2 通出さない） */
export function digestId(window: number): string {
  return `digest:${new Date(window).toISOString()}`;
}

export function isSlackNotice(x: unknown): x is SlackNotice {
  return v.is(SlackNoticeSchema, x);
}

/**
 * wrangler.jsonc の routines-metrics-slack の max_retries と同じにする（test/core/slack.test.ts が確かめる）。
 * この回数めの受け取りでまだ受け直すなら、あきらめたとして残す
 */
export const SLACK_MAX_ATTEMPTS = 20;

/** Slack の側の一時の失敗 */
const SLACK_RETRYABLE = new Set([
  "ratelimited",
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
]);

export type SlackVerdict =
  | { kind: "sent" }
  | { kind: "retry"; delaySeconds: number }
  | { kind: "fatal" };

/** D1 に残す。英小文字と `_` の 64 文字までだけを通す */
export function slackError(body: unknown): string | null {
  const r = obj(body);
  if (!r || r.ok === true) return null;
  const e = r.error;
  return typeof e === "string" && /^[a-z0-9_]{1,64}$/u.test(e) ? e : null;
}

/** 送った DM を後から書き換えるための宛先と時刻の印。ok で、どちらも空でない文字列のときだけ返す */
export type SlackMessageRef = { channel: string; ts: string };

export function slackMessageRef(body: unknown): SlackMessageRef | null {
  const r = obj(body);
  if (r?.ok !== true) return null;
  const { channel, ts } = r;
  return typeof channel === "string" && channel !== "" && typeof ts === "string" && ts !== ""
    ? { channel, ts }
    : null;
}

/** `chat.postMessage` は 200 でも ok が false なら失敗 */
export function classifySlack(
  status: number,
  body: unknown,
  retryAfter: string | null,
  attempts: number,
  now: number,
): SlackVerdict {
  if (status === 429) return { kind: "retry", delaySeconds: retryAfterSeconds(retryAfter, now) };
  if (status >= 500 || status === 408) {
    return { kind: "retry", delaySeconds: backoffSeconds(attempts) };
  }
  if (status < 200 || status >= 300) return { kind: "fatal" };
  if (obj(body)?.ok === true) return { kind: "sent" };
  const error = slackError(body);
  if (error === "ratelimited") {
    return { kind: "retry", delaySeconds: retryAfterSeconds(retryAfter, now) };
  }
  if (error !== null && SLACK_RETRYABLE.has(error)) {
    return { kind: "retry", delaySeconds: backoffSeconds(attempts) };
  }
  return { kind: "fatal" };
}

export const unreachable = (attempts: number): SlackVerdict => ({
  kind: "retry",
  delaySeconds: Math.max(DEFAULT_RETRY_AFTER_SECONDS, backoffSeconds(attempts)),
});

/** D1 の slack_notices に残す */
export type NoticeResult = "sent" | "skipped" | "retry" | "gave-up";

export function noticeResult(verdict: SlackVerdict, attempts: number): NoticeResult {
  if (verdict.kind === "sent") return "sent";
  if (verdict.kind === "fatal") return "gave-up";
  return attempts >= SLACK_MAX_ATTEMPTS ? "gave-up" : "retry";
}
