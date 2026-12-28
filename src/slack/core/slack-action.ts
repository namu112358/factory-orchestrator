import * as v from "valibot";

import { nonEmptyText, positiveInt, record } from "../../flow/core/schema.ts";
import type { HumanReason } from "../../flow/core/types.ts";

/** DM の中身。slack.ts が読む（slack.ts がこのファイルを読むので、循環しないようこちらに置く） */
export type DmInput = {
  repository: string;
  issue: number;
  title: string;
  reason: HumanReason;
  pr: number | null;
  /** 台帳のリポジトリ（環境変数のリポジトリでない）の知らせ。ボタンの値にリポジトリを載せる */
  scoped?: boolean;
  remind?: boolean;
  /** 問いを書いたコメントの文（逃がす前）。読めなかったときは持たない */
  question?: string;
  /** 人の番の入りの id（再通知の印は外したもの）。あれば答え待ちに「相談の文を出す」のボタンを出す */
  entry?: string;
};

/** Slack が勧める古さの上限（送り直しの使い回しを断る） */
const SLACK_SIGNATURE_MAX_AGE_SECONDS = 5 * 60;

const SIGNATURE = /^v0=[0-9a-f]{64}$/u;
const TIMESTAMP = /^\d{1,12}$/u;

/** 長さは公開の値（v0= と 64 桁）なので、長さが違えばすぐ断ってよい */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a.codePointAt(i) ?? 0) ^ (b.codePointAt(i) ?? 0);
  return diff === 0;
}

/** HMAC-SHA256 の 16 進（小文字）。src/<モジュール>/core/ は実行環境を読まないので、Worker が Web Crypto で渡す */
export type HmacHex = (secret: string, message: string) => Promise<string>;

/**
 * `v0=HMAC-SHA256(secret, "v0:{timestamp}:{body}")` を、時間の差が出ない比べ方で確かめる。now はミリ秒。
 * 時刻が now から SLACK_SIGNATURE_MAX_AGE_SECONDS より離れていれば（先でも後でも）断る
 */
export async function verifySlackSignature(input: {
  secret: string | undefined;
  timestamp: string | null;
  signature: string | null;
  body: string;
  now: number;
  hmac: HmacHex;
}): Promise<boolean> {
  const { secret, timestamp, signature, body, now } = input;
  if (!secret || timestamp === null || signature === null) return false;
  if (!TIMESTAMP.test(timestamp) || !SIGNATURE.test(signature)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > SLACK_SIGNATURE_MAX_AGE_SECONDS) return false;
  const hex = await input.hmac(secret, `v0:${timestamp}:${body}`);
  return sameText(`v0=${hex}`, signature);
}

/** Slack のボタンの value の上限（2000 字）に収めるため、入りの id を短く縛る */
const MAX_ENTRY = 200;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** 「相談の文を出す」のボタンの action_id（src/slack/core/slack-consult.ts） */
export const CONSULT_ACTION_ID = "factory-consult";

/** GitHub の owner（39 文字まで）と name（100 文字まで）を "/" でつないだ長さ */
const MAX_REPOSITORY = 140;

const ConsultValueSchema = record({
  issue: positiveInt,
  entry: nonEmptyText(MAX_ENTRY),
  repository: v.optional(nonEmptyText(MAX_REPOSITORY)),
});

/**
 * entry: 押したときに、まだ同じ人の番かを確かめるのに使う。
 * repository: 台帳のリポジトリの知らせだけに載せる（押しを、そのリポジトリのオーケストレーターと GitHub で確かめる）。
 * 載っていない押し（環境変数のリポジトリ・載せる前に出した知らせ）は、環境変数のリポジトリのもの
 */
export type ConsultValue = v.InferOutput<typeof ConsultValueSchema>;

export const consultValue = (value: ConsultValue): string => JSON.stringify(value);

export function parseConsultValue(text: string): ConsultValue | null {
  const parsed = v.safeParse(ConsultValueSchema, parseJson(text));
  return parsed.success ? parsed.output : null;
}

/** users はログイン名（小文字）→ Slack の ID（src/flow/core/slack-target.ts の parseSlackUsers）。同じ ID が何人にもあれば決めない */
export function loginOfSlackId(users: ReadonlyMap<string, string>, slackId: string): string | null {
  const logins = [...users].flatMap(([login, id]) => (id === slackId ? [login] : []));
  return logins.length === 1 ? (logins[0] ?? null) : null;
}

/** 押した人がその Issue の担当者（いなければ作った人）か。people は core/slack.ts の IssueMeta の people */
export const isIssuePerson = (people: readonly string[], login: string): boolean =>
  people.some((p) => p.toLowerCase() === login.toLowerCase());

const SLACK_ID = v.pipe(v.string(), v.regex(/^[A-Z0-9]{2,}$/u));
/** 外の送り先へは書かない（Slack の答えの URL に限る） */
const RESPONSE_URL = v.pipe(v.string(), v.startsWith("https://hooks.slack.com/"));

const ActionSchema = v.object({ action_id: v.string(), value: v.optional(v.string()) });

/** Slack の block_actions の payload のうち、読むものだけ。ほかの項目は捨てる */
const BlockActionsSchema = v.object({
  type: v.literal("block_actions"),
  user: v.object({ id: SLACK_ID }),
  actions: v.array(ActionSchema),
  response_url: v.optional(RESPONSE_URL),
});

/** form の `payload` の JSON を、block_actions として読む。ほかの種類・形の合わない値は null */
export function readBlockActions(
  payload: string | null,
): v.InferOutput<typeof BlockActionsSchema> | null {
  if (payload === null) return null;
  const parsed = v.safeParse(BlockActionsSchema, parseJson(payload));
  return parsed.success ? parsed.output : null;
}

/**
 * 使わなくなった「答えた・続ける」「答える」のボタンの action_id と、「答える」の入力欄の callback_id。
 * 出さなくなる前に送った DM・開いた入力欄から、まだ届く
 */
const RETIRED_ACTION_IDS: ReadonlySet<string> = new Set(["factory-continue", "factory-answer"]);
const RETIRED_CALLBACK_ID = "factory-answer";

export const RETIRED_TEXT =
  "このボタンは使えなくなりました（相談の文を出すか、Issue で答えてください）。";

const RetiredViewSchema = v.object({
  type: v.literal("view_submission"),
  view: v.object({ callback_id: v.literal(RETIRED_CALLBACK_ID) }),
});

/** 古いボタンの押し（action）か、古い入力欄の送り（view）。どちらでもなければ null */
export type RetiredPress = { kind: "action"; responseUrl: string | null } | { kind: "view" };

export function retiredPress(payload: string | null): RetiredPress | null {
  const p = readBlockActions(payload);
  if (p !== null) {
    return p.actions.some((a) => RETIRED_ACTION_IDS.has(a.action_id))
      ? { kind: "action", responseUrl: p.response_url ?? null }
      : null;
  }
  if (payload === null) return null;
  return v.is(RetiredViewSchema, parseJson(payload)) ? { kind: "view" } : null;
}

/** 古い入力欄の送りへの答え。入力欄を、断りの文だけの中身に置き換える（押した人にだけ見える） */
export const retiredView = () => ({
  response_action: "update" as const,
  view: {
    type: "modal" as const,
    title: { type: "plain_text" as const, text: "使えなくなりました" },
    close: { type: "plain_text" as const, text: "閉じる" },
    blocks: [{ type: "section", text: { type: "plain_text", text: RETIRED_TEXT } }],
  },
});

/**
 * 使わなくなった GITHUB_SYNC_QUEUE の伝言（「答えた・続ける」の押し・「答える」の送り）なら、種類と Issue を返す。
 * 出さなくなる前に積んだ分が届く。捨てた答えを人が追えるように Issue を記録に出すが、打った文は出さない
 */
export function retiredMessage(
  x: unknown,
): { kind: "slack-continue" | "slack-answer"; issue: number | null } | null {
  const r = v.safeParse(v.object({ kind: v.picklist(["slack-continue", "slack-answer"]) }), x);
  if (!r.success) return null;
  const issue = v.safeParse(v.object({ issue: positiveInt }), x);
  return { kind: r.output.kind, issue: issue.success ? issue.output.issue : null };
}

export type Refusal = "unknown-user" | "not-allowed" | "unverified" | "left";

export const REFUSAL_TEXT: Record<Refusal, string> = {
  "unknown-user":
    "あなたの Slack のアカウントが、GitHub のログイン名に結ばれていません（管理画面の「連携」で登録できます）。",
  "not-allowed":
    "この Issue の担当者（いなければ作った人）か、書き込みの権限のある人だけが押せます。",
  unverified: "押した人を GitHub で確かめられませんでした。少し待ってから押し直してください。",
  left: "この Issue はもう人の番ではありません（GitHub で今の姿を確かめてください）。",
};

/** 押した人にだけ見える文（response_url への POST の本文） */
export const ephemeral = (text: string) => ({
  response_type: "ephemeral" as const,
  replace_original: false,
  text,
});

/** 押すと Worker の `POST /slack` に届く */
export type ActionButton = {
  type: "button";
  text: { type: "plain_text"; text: string };
  action_id: string;
  value: string;
  style?: "primary";
};

/** 答え待ちだけに出す。押すと、Claude のセッションに貼る文を押した人にだけ見せる（GitHub にも D1 にも書かない） */
function consultButton(input: DmInput): ActionButton | null {
  if (input.reason !== "answer" || input.entry === undefined) return null;
  return {
    type: "button",
    text: { type: "plain_text", text: "相談の文を出す" },
    action_id: CONSULT_ACTION_ID,
    value: consultValue({
      issue: input.issue,
      entry: input.entry,
      ...(input.scoped === true ? { repository: input.repository } : {}),
    }),
  };
}

/** DM の「相談の文を出す」のボタン（出すときだけ） */
export const actionButtons = (input: DmInput): ActionButton[] =>
  [consultButton(input)].filter((b) => b !== null);
