import { backoffSeconds, DEFAULT_RETRY_AFTER_SECONDS, retryAfterSeconds } from "./dispatch.ts";
import { occupiesSlot, type Owners, slotKindOf } from "./gate.ts";
import { loginKey } from "./person.ts";
import type { Limits } from "./ports.ts";
import { APPROVAL_REMIND_MS, HUMAN_REMIND_MS } from "./rules.ts";
import { usageAlerts, type UsageView } from "./sql-usage.ts";
import type { IssueState } from "./types.ts";

/**
 * 人の番を Slack で知らせる（Issue #71）。判定と文面だけを持つ（Slack も GitHub も読まない。時刻は引数で受ける）。
 * 文面には、Issue の番号・題・人の番の理由・Issue と PR の URL だけを入れる（本文・コードは入れない）。
 */

/**
 * 人の番の理由。answer: 問いへの答え待ち・help: 助けが要る（失敗・チェックが止まった・Ready にできない）・
 * expired: 期限切れが続いた・fire: 起動できなかった・pr-closed: PR が閉じた・approve: Approve 待ち（人が確かめる PR）・
 * interactive: 人と対話するセッションで進める・missing: 続けるのに要る合図が足りない（Issue #136）・
 * reopened: 開き直した PR が Mergify の列に戻っていない（Issue #225）・pr-merged: PR はマージされたが Issue が開いたまま
 * （Issue #310）・other: ほかの理由。
 * approval は人の番の理由ではなく、Approve 待ちが APPROVAL_REMIND_MS 動かないときの DM の理由（Issue #122。番は外の番のまま）
 */
export type HumanReason =
  | "approval"
  | "answer"
  | "help"
  | "expired"
  | "fire"
  | "pr-closed"
  | "approve"
  | "interactive"
  | "missing"
  | "reopened"
  | "pr-merged"
  | "other";

/** 理由の文（Slack の文面に入れる） */
export const REASON_TEXT: Record<HumanReason, string> = {
  approval: "Approve を待っている",
  answer: "問いへの答え待ち",
  help: "助けが要る",
  expired: "期限切れが続いた",
  fire: "起動できなかった",
  "pr-closed": "PR が閉じた",
  approve: "Approve 待ち",
  interactive: "対話のセッションで進める",
  missing: "続けるのに要る合図（status:ready と implement:auto）がそろっていない",
  reopened: "開き直した PR が Mergify の列に戻っていない",
  "pr-merged": "PR はマージされたが Issue が開いたまま",
  other: "人の番になった",
};

/**
 * 理由ごとの、人がすること（DM の「すること:」の行。Issue #353）。人待ちの手引き（docs/human-wait.md）の「人がすること」を
 * 1 行に縮めたもの。help は、いくつかの人待ち（Routine の失敗・チェックが止まった・直しの上限・Ready にできない・PR が見えない）
 * をまとめた理由なので、どれにも当てはまる手にする
 */
export const ACTION_TEXT: Record<HumanReason, string> = {
  approval:
    "PR のチェック（check・pullfrog-approval）と Mergify の状態を確かめる。止まっていれば流し直す",
  answer: "Issue のコメントの問いに答え、答え終えたら needs:answer を外す",
  help: "Issue と PR のコメント・チェックを見て原因を直し、続けてよければ needs:help を外す",
  expired:
    "Routine が起動できているか・PR のチェックが止まっていないかを確かめ、続けてよければ needs:help を外す",
  fire: "起動の口の設定と Routine の状態を確かめて直し、needs:help を外す",
  "pr-closed": "PR を開き直すか、進め方を Issue に書いて needs:help を外す",
  approve: "PR の差分を確かめ、よければ Approve する",
  interactive:
    "対話のセッションで進める。AI に回すなら implement:interactive を外して implement:auto を付ける",
  missing:
    "AI に続けさせるなら status:ready と implement:auto を付ける（整え直すなら refine）。人が進めるなら何もしない",
  reopened: "PR のブランチに土台の最新を取り込むか、空でない commit を積む",
  "pr-merged":
    "PR の差分が受入条件を満たしていれば Issue を閉じる。残りがあれば Issue に書いて needs:help を外す",
  other: "Issue を開いて、今の状態を確かめる",
};

const isReason = (v: unknown): v is HumanReason =>
  typeof v === "string" && Object.hasOwn(REASON_TEXT, v);

/** Slack の利用者の ID の形（U か W で始まる英大文字と数字） */
const SLACK_USER = /^[UW][A-Z0-9]{2,}$/;
/** Slack のチャンネルの ID の形（C か G で始まる英大文字と数字） */
const SLACK_CHANNEL = /^[CG][A-Z0-9]{2,}$/;

/**
 * 秘密の値 SLACK_USERS（GitHub のログイン名 → Slack の利用者の ID の JSON。例: `{"octocat":"U0123ABCD"}`）を読む。
 * ログイン名は小文字にそろえる。形の合わない組・読めない JSON は捨てる（読めなければ空）
 */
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

/**
 * SLACK_USERS が設定の誤りか（空でなく、JSON の object として読めない・形の合わない組がある）。
 * 誤りのときは、対応の無い人と分けて記録する（設定を直す手がかり）
 */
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

/** 秘密の値 SLACK_DIGEST_CHANNEL がチャンネルの ID の形なら返す（無い・形が合わなければ null） */
export function digestChannel(text: string | undefined): string | null {
  const value = text?.trim() ?? "";
  return SLACK_CHANNEL.test(value) ? value : null;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
const pos = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;

/** Issue の題の長さの上限（文面に入れるとき） */
export const MAX_TITLE = 100;

/**
 * Issue の姿のうち、知らせに使うもの。people: 対応する人（担当者。いなければ作った人）のログイン名。
 * 本文は読まない。
 */
export type IssueMeta = { issue: number; title: string; people: string[]; open: boolean };

/** GitHub の Issue（`GET /repos/{owner}/{repo}/issues/{n}` の答え・一覧の 1 行）から、知らせに使うものを読む。PR・形の合わない行は null */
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

/** GitHub の Issue の一覧（配列）から、知らせに使うものを読む（PR・形の合わない行は捨てる） */
export function issueMetas(json: unknown): IssueMeta[] {
  return Array.isArray(json) ? json.flatMap((row) => issueMeta(row) ?? []) : [];
}

/** Slack の文面に入れる文を、そのまま出す形にする（`&`・`<`・`>` を逃がす。題に書かれたメンションを効かせない） */
export function escapeSlack(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const shortTitle = (title: string): string => {
  const one = title.replace(/\s+/g, " ").trim();
  return escapeSlack(one.length > MAX_TITLE ? `${one.slice(0, MAX_TITLE)}…` : one);
};

/** Issue と PR の URL */
export const issueUrl = (repository: string, issue: number): string =>
  `https://github.com/${repository}/issues/${issue}`;
export const pullUrl = (repository: string, pr: number): string =>
  `https://github.com/${repository}/pull/${pr}`;

/** Approve 待ちの DM の 2 行め（番は人の番でなく、外の番のまま） */
export const APPROVAL_DM_LINE = `Approve を待っています（Ready から ${APPROVAL_REMIND_MS / 3_600_000} 時間、動きがありません）`;

/** 人待ちの再通知の DM の 2 行め（Issue #197。人待ちに入ってから HUMAN_REMIND_MS たった） */
export const humanRemindLine = (reason: HumanReason): string =>
  `人の番のまま ${HUMAN_REMIND_MS / 3_600_000} 時間たちました（${REASON_TEXT[reason]}）`;

/** DM の「すること:」の行（Issue #353） */
export const actionLine = (reason: HumanReason): string => `すること: ${ACTION_TEXT[reason]}`;

/**
 * DM の文面（Issue の番号と題・理由・すること・Issue と PR の URL）。Approve 待ちの DM は、人の番とは別の文にする。
 * remind: 人待ちの再通知（Issue #197）なら true
 */
export function dmText(input: {
  repository: string;
  issue: number;
  title: string;
  reason: HumanReason;
  pr: number | null;
  remind?: boolean;
}): string {
  const second =
    input.reason === "approval"
      ? APPROVAL_DM_LINE
      : input.remind
        ? humanRemindLine(input.reason)
        : `人の番です（${REASON_TEXT[input.reason]}）`;
  const lines = [
    `#${input.issue} ${shortTitle(input.title)}`,
    second,
    actionLine(input.reason),
    `Issue: ${issueUrl(input.repository, input.issue)}`,
  ];
  if (input.pr !== null) lines.push(`PR: ${pullUrl(input.repository, input.pr)}`);
  return lines.join("\n");
}

/**
 * 休みの知らせの文面（Issue #326）。until: いちばん早く休みが解ける時刻。Slack の日時の書き方で、読む人の時間帯で出す
 * （読めない所では UTC の時刻を出す）
 */
export function restDmText(input: { until: number }): string {
  const iso = new Date(input.until).toISOString();
  const seconds = Math.floor(input.until / 1000);
  return [
    "起動の口のアカウントが、どれも使用量の上限で休みになりました。休みが解けるまで、起動を待たせます。",
    `いちばん早く休みが解ける時刻: <!date^${seconds}^{date_num} {time}|${iso}>`,
  ].join("\n");
}

/** 人の番に入ってからの時間（分・時間・日） */
export function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 時間`;
  return `${Math.floor(hours / 24)} 日`;
}

/** 指揮が持つ人の番の 1 件（知らせる理由のもの）。since: 人の番に入った時刻 */
export type HumanEntry = { issue: number; reason: HumanReason; since: number };

/** 指揮が持つ Approve 待ちの 1 件（Issue #122）。pr: Ready にした PR（分からなければ null）・since: Approve 待ちに入った時刻 */
export type ApprovalEntry = { issue: number; pr: number | null; since: number };

/** まとめの 1 件 */
export type DigestItem = { issue: number; title: string; reason: HumanReason; since: number };
/**
 * まとめの 1 人分（login: GitHub のログイン名・total: その人の件数・items: Issue の古い順。MAX_DIGEST_ITEMS 件まで。
 * キューの 1 通の大きさを抑えるため、出さない分は持たない）
 */
export type DigestGroup = { login: string; total: number; items: DigestItem[] };

/** Approve 待ちのまとめの 1 件 */
export type ApprovalItem = { issue: number; title: string; pr: number | null; since: number };
/** Approve 待ちのまとめの 1 人分（形は DigestGroup と同じ） */
export type ApprovalGroup = { login: string; total: number; items: ApprovalItem[] };

/** まとめで 1 人に出す Issue の数の上限（超えた分は件数だけ） */
export const MAX_DIGEST_ITEMS = 20;

/** 枠の使われ方（使っている本数と上限） */
export type SlotUse = { used: number; limit: number };

/**
 * 1 人分の枠の使われ方（Issue #193）。login: 持ち主のログイン名（分からない Issue は null にまとめる）・used と limit: 人ごとの枠
 * （リファインメントの枠を分けて数えるときは実装の枠）。refine: リファインメントの枠（分けて数えるときだけ。Issue #204）
 */
export type OwnerSlots = { login: string | null; used: number; limit: number; refine?: SlotUse };

/**
 * 待ちの列と枠の数字（Issue #193）。working: 作業中の本数（AI の番と、Approve 待ちでない外の番。着手の関門の枠と同じ数え方）・
 * waiting: 待ちの番の本数・oldestWaitingSince: いちばん古い待ち始めの時刻（無ければ null）・owners: 作業中のある人ごとの使われ方
 * （ログイン名の順。持ち主の分からないものは最後）・total: 全体の上限（WIP_LIMIT_TOTAL。無ければ null）
 */
export type QueueStats = {
  working: number;
  waiting: number;
  oldestWaitingSince: number | null;
  owners: OwnerSlots[];
  total: number | null;
};

/**
 * Issue の状態と持ち主から、待ちの列と枠の数字を作る（Issue #193）。作業中・持ち主・枠の種類の数え方は、着手の関門
 * （core/gate.ts）と同じ（作業中の Issue は回の持ち主・待ちの Issue は今の持ち主。ログイン名の大文字と小文字は区別しない）。
 * limits.refinePerOwner があれば、リファインメントの枠を分けて数える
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

/** いちばん長い待ちの時間（ミリ秒。待ちが無い・待ち始めが分からなければ null）。now は数えた時刻 */
export function longestWait(q: QueueStats, now: number): number | null {
  return q.waiting > 0 && q.oldestWaitingSince !== null
    ? Math.max(0, now - q.oldestWaitingSince)
    : null;
}

/**
 * 待ちの列と枠の行（まとめの先頭。Issue #193）。例: `作業中 3 本（枠 alice 2/3・bob 1/3）・待ち 2 本（最長 1 時間）`。
 * 全体の上限があれば枠の終わりに `全体 3/10` を足す。待ちが 0 件なら最長の時間を出さない。作業中も待ちも 0 件なら null（行を出さない）
 */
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
 * まとめ。count: 人の番で入れた Issue の件数（何人に入っていても 1 件）・groups: 人の番の人ごとの一覧。
 * approvals: Approve を待っている PR（人の番とは別の見出し。Issue #122。この形より前にキューに積んだまとめには無い）。
 * queue: 待ちの列と枠の数字（Issue #193。この形より前にキューに積んだまとめには無い）。
 * sqlUsage: 指揮の SQLite の今日の読み書きの行・上限・しきい値（Issue #285。読めなかった・この形より前に積んだまとめには無い）
 */
export type Digest = {
  count: number;
  groups: DigestGroup[];
  approvals?: { count: number; groups: ApprovalGroup[] };
  queue?: QueueStats;
  sqlUsage?: SqlUsage;
};

/** 今日の読み書きの行と、まとめに 1 行足すしきい値（Issue #285） */
export type SqlUsage = UsageView & { alertRatio: number };

/** 数を 3 桁ごとに `,` で区切る（例 85000 → `85,000`） */
const grouped = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/**
 * 指揮の SQLite の行（Issue #285）。読み・書きのどちらかの割合がしきい値を超えたときだけ、例
 * `指揮の SQLite: 今日の書きの行が上限の 85%（85,000 / 100,000）`。両方なら `・` でつなぐ。超えていなければ null（行を出さない）
 */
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

/**
 * 人の番の一覧・Approve 待ちの一覧と、開いている Issue の姿から、まとめを人ごとに作る。
 * 開いている一覧に無い Issue（閉じた・読めなかった）・対応する人のいない Issue は入れない。担当者が何人もいれば、それぞれの人に入れる。
 * 人の中では入った古い順（同じなら番号の小さい順）。人の並びは、いちばん古い Issue の順（同じならログイン名の順）。
 */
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

/** まとめに入れた Issue の件数（人の番と Approve 待ちの合計。同じ Issue が両方に入ることは無い） */
export function digestCount(d: Digest): number {
  return d.count + (d.approvals?.count ?? 0);
}

/**
 * まとめを送るか（Issue #193）。人の番・Approve 待ち・待ちの列のどれかが 1 件以上なら送る。3 つとも 0 件なら送らない
 * （作業中の本数だけがあるときも送らない）
 */
export function digestWanted(d: Digest): boolean {
  return digestCount(d) > 0 || (d.queue?.waiting ?? 0) > 0;
}

/**
 * まとめの文面。人ごとに、メンション（Slack の ID が無ければログイン名）・件数・Issue の一覧
 * （番号・題・理由・人の番に入ってからの時間。古い順）。Approve を待っている PR は、別の見出しで同じ形に出す
 * （番号・題・PR・Approve 待ちに入ってからの時間）。0 件の見出しは出さない。先頭に、待ちの列と枠の行（queueLine）を出す
 * （作業中も待ちも 0 件なら出さない）。その次に、指揮の SQLite の読み書きの行がしきい値を超えたときだけ 1 行出す
 * （sqlUsageLine。Issue #285）。now はまとめを作った時刻。
 */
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
 * dm: 人の番に入った 1 回の知らせ（id は指揮が入りごとに付ける。配り直しでも同じ）。pr: その時の Issue の PR（無ければ null）。
 *   Approve 待ちが APPROVAL_REMIND_MS 動かないときの 1 回の知らせも dm（reason は approval。id は Approve 待ちの入りごと）。
 *   remind: 人待ちが HUMAN_REMIND_MS 続いたときの再通知なら true（Issue #197。id は入りの id に `:remind` を付けたもの。
 *   項目が無ければ 1 通め）。
 * digest: 毎時のまとめ（id は時間帯で決まる。at はまとめを作った時刻）。
 */
export type DmNotice = {
  kind: "dm";
  id: string;
  issue: number;
  reason: HumanReason;
  pr: number | null;
  remind?: true;
};
export type DigestNotice = { kind: "digest"; id: string; at: number } & Digest;
/**
 * rest: 持ち主の口のアカウントがどれも使用量の上限で休みになった、1 回の知らせ（Issue #326。id は core/account-rest.ts の
 * restNoticeId。休みが続く間は同じ）。owner: 持ち主（小文字のログイン名。既定の口は null）・until: いちばん早く休みが解ける時刻
 */
export type RestNotice = { kind: "rest"; id: string; owner: string | null; until: number };
export type SlackNotice = DmNotice | DigestNotice | RestNotice;

/** 人待ちの再通知の ID に付ける印（入りの id の後ろに付ける。1 通めと別の ID にする） */
export const REMIND_SUFFIX = ":remind";

/** 人待ちの再通知の ID（入りの id に REMIND_SUFFIX を付ける） */
export const remindId = (id: string): string => `${id}${REMIND_SUFFIX}`;

/** 知らせの ID から、人待ちの入りの id を取り出す（再通知の印があれば外す） */
export const entryIdOf = (id: string): string =>
  id.endsWith(REMIND_SUFFIX) ? id.slice(0, -REMIND_SUFFIX.length) : id;

/** まとめの知らせの ID（時間帯ごとに 1 つ。同じ時間帯に 2 通出さない） */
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
/** Approve 待ちの見出し（無ければ 0 件として読む。この形より前に積んだまとめ） */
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
/** 待ちの列と枠の数字の待ちの本数（無ければ 0 として読む。この形より前に積んだまとめ。形が合わなければ null） */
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

/** 読み書きの行（無ければ通す。この形より前に積んだまとめ・読めなかったまとめ。Issue #285） */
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

/** キューから受けた中身が、知らせの形か */
export function isSlackNotice(v: unknown): v is SlackNotice {
  const r = obj(v);
  if (!r || !text(r.id)) return false;
  if (r.kind === "dm") {
    return (
      pos(r.issue) !== null &&
      isReason(r.reason) &&
      (r.pr === null || pos(r.pr) !== null) &&
      (r.remind === undefined || r.remind === true)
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
 * 知らせのキューで、受け直しをあきらめる受け取りの回数（wrangler.jsonc の routines-metrics-slack の max_retries と同じ。
 * test/core/slack.test.ts が確かめる）。この回数めの受け取りでまだ受け直すなら、あきらめたとして残す
 */
export const SLACK_MAX_ATTEMPTS = 20;

/** Slack の答えのうち、やり直せる `error` の語（Slack の側の一時の失敗） */
const SLACK_RETRYABLE = new Set([
  "ratelimited",
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
]);

/** Slack の答え。sent: 送れた・retry: 遅らせてやり直す・fatal: やり直しても無駄 */
export type SlackVerdict =
  | { kind: "sent" }
  | { kind: "retry"; delaySeconds: number }
  | { kind: "fatal" };

/** Slack の答えの `error` の語（ok が false のとき）。無ければ null。英小文字と `_` の 64 文字までだけを残す */
export function slackError(body: unknown): string | null {
  const r = obj(body);
  if (!r || r.ok === true) return null;
  const e = r.error;
  return typeof e === "string" && /^[a-z0-9_]{1,64}$/.test(e) ? e : null;
}

/**
 * `chat.postMessage` の答えを分ける。429 は Retry-After を待つ（読めなければ既定の秒数）。5xx・408 は間を空けてやり直す。
 * 200 でも ok が false なら失敗（`error` の語が一時の失敗ならやり直す。ほかはやり直しても無駄）。
 */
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

/** 通信の失敗（Slack に届かない）の答え */
export const unreachable = (attempts: number): SlackVerdict => ({
  kind: "retry",
  delaySeconds: Math.max(DEFAULT_RETRY_AFTER_SECONDS, backoffSeconds(attempts)),
});

/** 知らせの結果（D1 の slack_notices に残す）。sent: 送った・skipped: 送らなかった・retry: 遅らせてやり直す・gave-up: あきらめた */
export type NoticeResult = "sent" | "skipped" | "retry" | "gave-up";

/** 答えと受け取りの回数から、残す結果を決める（やり直す答えでも、受け取りの回数が上限なら、あきらめた） */
export function noticeResult(verdict: SlackVerdict, attempts: number): NoticeResult {
  if (verdict.kind === "sent") return "sent";
  if (verdict.kind === "fatal") return "gave-up";
  return attempts >= SLACK_MAX_ATTEMPTS ? "gave-up" : "retry";
}
