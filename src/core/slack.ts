import { backoffSeconds, DEFAULT_RETRY_AFTER_SECONDS, retryAfterSeconds } from "./dispatch.ts";
import { SLACK_DEF } from "./flow.ts";
import { occupiesSlot, type Owners, slotKindOf } from "./gate.ts";
import { loginKey } from "./person.ts";
import type { Limits } from "./ports.ts";
import { APPROVAL_REMIND_MS, HUMAN_REMIND_MS } from "./rules.ts";
import { usageAlerts, type UsageView } from "./sql-usage.ts";
import type { IssueState } from "./types.ts";

/**
 * 文面には、Issue の番号・題・人の番の理由・Issue と PR の URL だけを入れる（本文・コードは入れない）。DM の URL はリンクのボタンに置く。
 * 例外は、答え待ちの人の番の DM と再通知に出す問いの文（送るときに GitHub から読み、D1・指揮には残さない）。
 */

/** approval は人の番の理由ではない（番は外の番のまま） */
export const HUMAN_REASONS = [
  "approval",
  "answer",
  "help",
  "expired",
  "fire",
  "pr-closed",
  "approve",
  "interactive",
  "missing",
  "reopened",
  "pr-merged",
  "other",
] as const;

export type HumanReason = (typeof HUMAN_REASONS)[number];

const fromFlow = (pick: (r: HumanReason) => string): Record<HumanReason, string> =>
  Object.fromEntries(HUMAN_REASONS.map((r) => [r, pick(r)])) as Record<HumanReason, string>;

export const REASON_TEXT = fromFlow((r) => SLACK_DEF[r].text);

export const ACTION_TEXT = fromFlow((r) => SLACK_DEF[r].action);

const isReason = (v: unknown): v is HumanReason =>
  typeof v === "string" && Object.hasOwn(REASON_TEXT, v);

const SLACK_USER = /^[UW][A-Z0-9]{2,}$/;
const SLACK_CHANNEL = /^[CG][A-Z0-9]{2,}$/;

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
const obj = (v: unknown): Json | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
const pos = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;

export const MAX_TITLE = 100;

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

/** 題に書かれたメンションを効かせない */
export function escapeSlack(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const shortTitle = (title: string): string => {
  const one = title.replace(/\s+/g, " ").trim();
  return escapeSlack(one.length > MAX_TITLE ? `${one.slice(0, MAX_TITLE)}…` : one);
};

export const issueUrl = (repository: string, issue: number): string =>
  `https://github.com/${repository}/issues/${issue}`;
export const pullUrl = (repository: string, pr: number): string =>
  `https://github.com/${repository}/pull/${pr}`;

export const APPROVAL_DM_LINE = `Approve を待っています（Ready から ${APPROVAL_REMIND_MS / 3_600_000} 時間、動きがありません）`;

export const humanRemindLine = (reason: HumanReason): string =>
  `人の番のまま ${HUMAN_REMIND_MS / 3_600_000} 時間たちました（${REASON_TEXT[reason]}）`;

export const actionLine = (reason: HumanReason): string => `すること: ${ACTION_TEXT[reason]}`;

export type DmInput = {
  repository: string;
  issue: number;
  title: string;
  reason: HumanReason;
  pr: number | null;
  remind?: boolean;
  /** 問いを書いたコメントの文（逃がす前）。読めなかったときは持たない */
  question?: string;
};

const dmLines = (input: DmInput): string[] => {
  const second =
    input.reason === "approval"
      ? APPROVAL_DM_LINE
      : input.remind
        ? humanRemindLine(input.reason)
        : `人の番です（${REASON_TEXT[input.reason]}）`;
  return [`#${input.issue} ${shortTitle(input.title)}`, second, actionLine(input.reason)];
};

/** 通知と、ブロックを出せない所に出る文。URL はブロックのボタンに置く */
export function dmText(input: DmInput): string {
  return dmLines(input).join("\n");
}

export type LinkButton = {
  type: "button";
  text: { type: "plain_text"; text: string };
  url: string;
};

export type DmBlock =
  | { type: "section"; text: { type: "mrkdwn"; text: string } }
  | { type: "actions"; elements: LinkButton[] };

const linkButton = (text: string, url: string): LinkButton => ({
  type: "button",
  text: { type: "plain_text", text },
  url,
});

/** リンクのボタンは押しても Worker に届かない（URL を開くだけ） */
export function dmBlocks(input: DmInput): DmBlock[] {
  const buttons = [linkButton("Issue を開く", issueUrl(input.repository, input.issue))];
  if (input.pr !== null) buttons.push(linkButton("PR を開く", pullUrl(input.repository, input.pr)));
  const question = input.question === undefined ? null : questionText(input.question);
  return [
    { type: "section", text: { type: "mrkdwn", text: dmText(input) } },
    ...(question === null
      ? []
      : [{ type: "section" as const, text: { type: "mrkdwn" as const, text: question } }]),
    { type: "actions", elements: buttons },
  ];
}

/** Slack の section の文の上限 */
export const MAX_SECTION_TEXT = 3000;

export const QUESTION_HEAD = "*問い*（Issue のコメント）\n";
export const QUESTION_MORE = "\n…（続きは Issue）";

/**
 * 問いの文を、逃がした後の長さで区画の上限（見出しと「続きは Issue」を含む）に収める。空なら null。
 * 切る位置は逃がす前の文の文字（サロゲートの組を割らない）で決めるので、`&amp;` やリンクの途中では切れない
 */
export function questionText(body: string): string | null {
  const raw = body.trim();
  if (raw.length === 0) return null;
  const whole = escapeSlack(raw);
  if (QUESTION_HEAD.length + whole.length <= MAX_SECTION_TEXT) return QUESTION_HEAD + whole;
  const room = MAX_SECTION_TEXT - QUESTION_HEAD.length - QUESTION_MORE.length;
  let kept = "";
  for (const ch of raw) {
    const next = escapeSlack(ch);
    if (kept.length + next.length > room) break;
    kept += next;
  }
  return QUESTION_HEAD + kept.trimEnd() + QUESTION_MORE;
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

export type DigestItem = { issue: number; title: string; reason: HumanReason; since: number };
/**
 * items: 古い順に MAX_DIGEST_ITEMS 件まで（キューの 1 通の大きさを抑えるため、出さない分は持たない）
 */
export type DigestGroup = { login: string; total: number; items: DigestItem[] };

export type ApprovalItem = { issue: number; title: string; pr: number | null; since: number };
export type ApprovalGroup = { login: string; total: number; items: ApprovalItem[] };

/** 超えた分は件数だけ */
export const MAX_DIGEST_ITEMS = 20;

export type SlotUse = { used: number; limit: number };

/**
 * login: 持ち主の分からない Issue は null にまとめる・used と limit: リファインメントの枠を分けて数えるときは実装の枠・
 * refine: 分けて数えるときだけ
 */
export type OwnerSlots = { login: string | null; used: number; limit: number; refine?: SlotUse };

/**
 * working: 作業中の本数（AI の番と、Approve 待ちでない外の番。着手の関門の枠と同じ数え方）・
 * owners: ログイン名の順。持ち主の分からないものは最後・total: WIP_LIMIT_TOTAL（無ければ null）
 */
export type QueueStats = {
  working: number;
  waiting: number;
  oldestWaitingSince: number | null;
  owners: OwnerSlots[];
  total: number | null;
};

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

/** 例: `作業中 3 本（枠 alice 2/3・bob 1/3・全体 3/10）・待ち 2 本（最長 1 時間）` */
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
  return (
    `作業中 ${q.working} 本${q.working > 0 && slots.length > 0 ? `（枠 ${slots.join("・")}）` : ""}` +
    `・待ち ${q.waiting} 本${wait === null ? "" : `（最長 ${formatAge(wait)}）`}`
  );
}

/**
 * count: 人の番で入れた Issue の件数（何人に入っていても 1 件）。
 * approvals・queue・sqlUsage は、この形より前にキューに積んだまとめには無い（sqlUsage は読めなかったときも無い）
 */
export type Digest = {
  count: number;
  groups: DigestGroup[];
  approvals?: { count: number; groups: ApprovalGroup[] };
  queue?: QueueStats;
  sqlUsage?: SqlUsage;
};

export type SqlUsage = UsageView & { alertRatio: number };

/** 85000 → `85,000` */
const grouped = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** 例 `指揮の SQLite: 今日の書きの行が上限の 85%（85,000 / 100,000）`。しきい値を超えていなければ null */
export function sqlUsageLine(u: SqlUsage): string | null {
  const alerts = usageAlerts(u, u.alertRatio);
  if (alerts.length === 0) return null;
  const parts = alerts.map(
    (a) =>
      `${a.kind === "read" ? "読み" : "書き"}の行が上限の ${Math.floor(a.ratio * 100)}%` +
      `（${grouped(a.rows)} / ${grouped(a.limit)}）`,
  );
  return `指揮の SQLite: 今日の${parts.join("・")}`;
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
  const groups = new Map<string, { login: string; items: T[] }>();
  const issues = new Set<number>();
  for (const entry of entries) {
    const meta = byIssue.get(entry.issue);
    if (!meta) continue;
    for (const login of meta.people) {
      const key = login.toLowerCase();
      const group = groups.get(key) ?? { login, items: [] };
      group.items.push(item(entry, meta));
      groups.set(key, group);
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
    count: number,
    groups: readonly Group<T>[],
    detail: (item: T) => string,
  ) => {
    if (count === 0) return;
    if (lines.length > 0) lines.push("");
    lines.push(`${heading}（${count} 件）`);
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

/**
 * Slack の知らせのキュー（routines-metrics-slack）の中身。
 * dm: id は指揮が入りごとに付ける（配り直しでも同じ）。Approve 待ちが APPROVAL_REMIND_MS 動かないときの知らせも dm
 *   （reason は approval。id は Approve 待ちの入りごと）。remind: 人待ちが HUMAN_REMIND_MS 続いたときの再通知
 *   （id は入りの id に `:remind` を付けたもの）。
 * digest: id は時間帯で決まる。
 */
export type DmNotice = {
  kind: "dm";
  id: string;
  issue: number;
  reason: HumanReason;
  pr: number | null;
  remind?: true;
  /** 理由が answer のときだけ。問いを書いたコメントの番号（文は持たない） */
  commentId?: number;
};
export type DigestNotice = { kind: "digest"; id: string; at: number } & Digest;
/**
 * 持ち主の口のアカウントがどれも使用量の上限で休みになった知らせ。id は core/account-rest.ts の restNoticeId（休みが続く間は同じ）。
 * owner: 小文字のログイン名（既定の口は null）・until: いちばん早く休みが解ける時刻
 */
export type RestNotice = { kind: "rest"; id: string; owner: string | null; until: number };
export type SlackNotice = DmNotice | DigestNotice | RestNotice;

/** 1 通めと別の ID にする */
export const REMIND_SUFFIX = ":remind";

export const remindId = (id: string): string => `${id}${REMIND_SUFFIX}`;

export const entryIdOf = (id: string): string =>
  id.endsWith(REMIND_SUFFIX) ? id.slice(0, -REMIND_SUFFIX.length) : id;

/** 時間帯ごとに 1 つ（同じ時間帯に 2 通出さない） */
export function digestId(window: number): string {
  return `digest:${new Date(window).toISOString()}`;
}

const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isItem = (v: unknown): v is DigestItem => {
  const r = obj(v);
  return (
    !!r &&
    pos(r.issue) !== null &&
    typeof r.title === "string" &&
    isReason(r.reason) &&
    typeof r.since === "number" &&
    Number.isFinite(r.since)
  );
};
const isApprovalItem = (v: unknown): v is ApprovalItem => {
  const r = obj(v);
  return (
    !!r &&
    pos(r.issue) !== null &&
    typeof r.title === "string" &&
    (r.pr === null || pos(r.pr) !== null) &&
    typeof r.since === "number" &&
    Number.isFinite(r.since)
  );
};
const isGroupOf =
  <T>(isOne: (v: unknown) => v is T) =>
  (v: unknown): v is Group<T> => {
    const r = obj(v);
    return (
      !!r &&
      text(r.login) &&
      pos(r.total) !== null &&
      Array.isArray(r.items) &&
      r.items.length > 0 &&
      r.items.every(isOne)
    );
  };
const isGroup = isGroupOf(isItem);
const isApprovalGroup = isGroupOf(isApprovalItem);
const count = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
/** 無ければ 0 件として読む（この形より前に積んだまとめ） */
const approvalsOk = (v: unknown): number | null => {
  if (v === undefined) return 0;
  const r = obj(v);
  const n = count(r?.count);
  return r && n !== null && Array.isArray(r.groups) && r.groups.every(isApprovalGroup) ? n : null;
};

const isSlotUse = (v: unknown): v is SlotUse => {
  const r = obj(v);
  return !!r && count(r.used) !== null && pos(r.limit) !== null;
};
const isOwnerSlots = (v: unknown): v is OwnerSlots => {
  const r = obj(v);
  return (
    !!r &&
    (r.login === null || text(r.login)) &&
    count(r.used) !== null &&
    pos(r.limit) !== null &&
    (r.refine === undefined || isSlotUse(r.refine))
  );
};
/** 無ければ 0 として読む（この形より前に積んだまとめ） */
const queueOk = (v: unknown): number | null => {
  if (v === undefined) return 0;
  const r = obj(v);
  const waiting = count(r?.waiting);
  const ok =
    !!r &&
    count(r.working) !== null &&
    (r.oldestWaitingSince === null ||
      (typeof r.oldestWaitingSince === "number" && Number.isFinite(r.oldestWaitingSince))) &&
    Array.isArray(r.owners) &&
    r.owners.every(isOwnerSlots) &&
    (r.total === null || pos(r.total) !== null);
  return ok ? waiting : null;
};

/** 無ければ通す（この形より前に積んだまとめ・読めなかったまとめ） */
const sqlUsageOk = (v: unknown): boolean => {
  if (v === undefined) return true;
  const r = obj(v);
  const num = (x: unknown) => typeof x === "number" && Number.isFinite(x);
  const ratio = (x: unknown) => x === null || num(x);
  return (
    !!r &&
    typeof r.day === "string" &&
    count(r.rowsRead) !== null &&
    count(r.rowsWritten) !== null &&
    num(r.readLimit) &&
    num(r.writtenLimit) &&
    ratio(r.readRatio) &&
    ratio(r.writtenRatio) &&
    num(r.alertRatio)
  );
};

export function isSlackNotice(v: unknown): v is SlackNotice {
  const r = obj(v);
  if (!r || !text(r.id)) return false;
  if (r.kind === "dm") {
    return (
      pos(r.issue) !== null &&
      isReason(r.reason) &&
      (r.pr === null || pos(r.pr) !== null) &&
      (r.remind === undefined || r.remind === true) &&
      (r.commentId === undefined || pos(r.commentId) !== null)
    );
  }
  if (r.kind === "rest") {
    return (
      (r.owner === null || text(r.owner)) && typeof r.until === "number" && Number.isFinite(r.until)
    );
  }
  const human = count(r.count);
  const approvals = approvalsOk(r.approvals);
  const waiting = queueOk(r.queue);
  return (
    r.kind === "digest" &&
    typeof r.at === "number" &&
    Number.isFinite(r.at) &&
    human !== null &&
    approvals !== null &&
    waiting !== null &&
    sqlUsageOk(r.sqlUsage) &&
    human + approvals + waiting > 0 &&
    Array.isArray(r.groups) &&
    r.groups.every(isGroup)
  );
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
  return typeof e === "string" && /^[a-z0-9_]{1,64}$/.test(e) ? e : null;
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
