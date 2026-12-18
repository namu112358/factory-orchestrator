import * as v from "valibot";

import { FLOW } from "../../flow/core/flow.ts";
import { LABELS } from "../../flow/core/labels.ts";
import { nonEmptyText, positiveInt, record } from "../../flow/core/schema.ts";
import type { HumanReason, WaitKind } from "../../flow/core/types.ts";

/** DM の中身。slack.ts が読む（slack.ts がこのファイルを読むので、循環しないようこちらに置く） */
export type DmInput = {
  repository: string;
  issue: number;
  title: string;
  reason: HumanReason;
  pr: number | null;
  remind?: boolean;
  /** 問いを書いたコメントの文（逃がす前）。読めなかったときは持たない */
  question?: string;
  /** 人の番の入りの id（再通知の印は外したもの）。あれば「答えた・続ける」（答え待ちは「答える」も）のボタンを出す */
  entry?: string;
  /** 問いを書いたコメントの番号。「答える」の入力欄が、開くときに GitHub から読む */
  commentId?: number | undefined;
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

/** 「答えた・続ける」のボタンの action_id */
export const CONTINUE_ACTION_ID = "factory-continue";

/**
 * 人の番の理由 → 人が外すと続く待ちの種類（flow.json の waits の slack と kind）。外して続かない理由（Approve 待ち・
 * 対話・人が止めた・見つからない）は null（ボタンを出さない）
 */
export function releaseKindOf(reason: HumanReason): WaitKind | null {
  const kinds = new Set(
    FLOW.waits.flatMap((w) => (w.slack === reason && w.humanRelease && w.kind ? [w.kind] : [])),
  );
  const [kind] = kinds;
  return kinds.size === 1 && kind !== undefined ? kind : null;
}

export const releaseLabel = (kind: WaitKind): string =>
  kind === "answer" ? LABELS.answer : LABELS.help;

/** Slack のボタンの value の上限（2000 字）に収めるため、入りの id を短く縛る */
const MAX_ENTRY = 200;

const ContinueValueSchema = record({
  issue: positiveInt,
  entry: nonEmptyText(MAX_ENTRY),
  wait: v.picklist(["answer", "help"]),
});

/** entry: 人の番の入りの id（再通知の印は外したもの） */
export type ContinueValue = v.InferOutput<typeof ContinueValueSchema>;

export const continueValue = (value: ContinueValue): string => JSON.stringify(value);

export function parseContinueValue(text: string): ContinueValue | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = v.safeParse(ContinueValueSchema, json);
  return parsed.success ? parsed.output : null;
}

/** 「答える」のボタンの action_id（src/slack/core/slack-answer.ts） */
export const ANSWER_ACTION_ID = "factory-answer";

const AnswerValueSchema = record({
  issue: positiveInt,
  entry: nonEmptyText(MAX_ENTRY),
  comment: v.nullable(positiveInt),
});

/** comment: 問いを書いたコメントの番号（human_entries.comment_id。文は持たない） */
export type AnswerValue = v.InferOutput<typeof AnswerValueSchema>;

const answerValue = (value: AnswerValue): string => JSON.stringify(value);

export function parseAnswerValue(text: string): AnswerValue | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = v.safeParse(AnswerValueSchema, json);
  return parsed.success ? parsed.output : null;
}

/** 「相談の文を出す」のボタンの action_id（src/slack/core/slack-consult.ts） */
export const CONSULT_ACTION_ID = "factory-consult";

const ConsultValueSchema = record({ issue: positiveInt, entry: nonEmptyText(MAX_ENTRY) });

/** entry: 押したときに、まだ同じ人の番かを確かめるのに使う */
export type ConsultValue = v.InferOutput<typeof ConsultValueSchema>;

export const consultValue = (value: ConsultValue): string => JSON.stringify(value);

export function parseConsultValue(text: string): ConsultValue | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = v.safeParse(ConsultValueSchema, json);
  return parsed.success ? parsed.output : null;
}

/** 同じ DM の 2 回の押し・Slack の送り直し・1 通めと再通知の押しは、同じ鍵になる */
export const actionKey = (value: ContinueValue): string => `${value.entry}:${value.wait}`;

/** users はログイン名（小文字）→ Slack の ID（core/slack.ts の parseSlackUsers）。同じ ID が何人にもあれば決めない */
export function loginOfSlackId(users: ReadonlyMap<string, string>, slackId: string): string | null {
  const logins = [...users].flatMap(([login, id]) => (id === slackId ? [login] : []));
  return logins.length === 1 ? (logins[0] ?? null) : null;
}

/** 押した人がその Issue の担当者（いなければ作った人）か。people は core/slack.ts の IssueMeta の people */
export const isIssuePerson = (people: readonly string[], login: string): boolean =>
  people.some((p) => p.toLowerCase() === login.toLowerCase());

export const SLACK_ID = v.pipe(v.string(), v.regex(/^[A-Z0-9]{2,}$/u));
/** 外の送り先へは書かない（Slack の答えの URL に限る） */
export const RESPONSE_URL = v.pipe(v.string(), v.startsWith("https://hooks.slack.com/"));

const ActionSchema = v.object({ action_id: v.string(), value: v.optional(v.string()) });

/** Slack の block_actions の payload のうち、読むものだけ。ほかの項目は捨てる */
const BlockActionsSchema = v.object({
  type: v.literal("block_actions"),
  user: v.object({ id: SLACK_ID }),
  actions: v.array(ActionSchema),
  response_url: v.optional(RESPONSE_URL),
  channel: v.optional(v.object({ id: SLACK_ID })),
  container: v.optional(v.object({ message_ts: v.optional(nonEmptyText(64)) })),
  trigger_id: v.optional(nonEmptyText(256)),
});

export type BlockActions = v.InferOutput<typeof BlockActionsSchema>;

/** form の `payload` の JSON を、block_actions として読む。ほかの種類・形の合わない値は null */
export function readBlockActions(payload: string | null): BlockActions | null {
  if (payload === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    return null;
  }
  const parsed = v.safeParse(BlockActionsSchema, json);
  return parsed.success ? parsed.output : null;
}

/** 押しを受けて積むもの（`ts`・`channel` は押した DM。無ければ書き換えない） */
export type ContinuePress = {
  user: string;
  value: ContinueValue;
  responseUrl: string | null;
  channel: string | null;
  ts: string | null;
};

/**
 * form の `payload` の JSON を読む。block_actions で、このボタンの押しで、value が読めるときだけ返す。
 * ほか（別のボタン・別の種類・形の合わない値）は null（受け口は 200 で何もしない）
 */
export function continuePress(payload: string | null): ContinuePress | null {
  const p = readBlockActions(payload);
  if (p === null) return null;
  const action = p.actions.find((a) => a.action_id === CONTINUE_ACTION_ID);
  const value = action?.value === undefined ? null : parseContinueValue(action.value);
  if (value === null) return null;
  return {
    user: p.user.id,
    value,
    responseUrl: p.response_url ?? null,
    channel: p.channel?.id ?? null,
    ts: p.container?.message_ts ?? null,
  };
}

const SlackContinueSchema = record({
  kind: v.literal("slack-continue"),
  issue: positiveInt,
  entry: nonEmptyText(MAX_ENTRY),
  wait: v.picklist(["answer", "help"]),
  key: nonEmptyText(),
  user: SLACK_ID,
  responseUrl: v.nullable(RESPONSE_URL),
  channel: v.nullable(SLACK_ID),
  ts: v.nullable(nonEmptyText(64)),
});

/** GITHUB_SYNC_QUEUE に積む「答えた・続ける」の押し */
export type SlackContinue = v.InferOutput<typeof SlackContinueSchema>;

export function isSlackContinue(x: unknown): x is SlackContinue {
  return v.is(SlackContinueSchema, x);
}

export function slackContinue(press: ContinuePress): SlackContinue {
  return {
    kind: "slack-continue",
    issue: press.value.issue,
    entry: press.value.entry,
    wait: press.value.wait,
    key: actionKey(press.value),
    user: press.user,
    responseUrl: press.responseUrl,
    channel: press.channel,
    ts: press.ts,
  };
}

export type Refusal = "unknown-user" | "not-allowed" | "unverified" | "left";

export const REFUSAL_TEXT: Record<Refusal, string> = {
  "unknown-user":
    "あなたの Slack のアカウントが、GitHub のログイン名に結ばれていません（SLACK_USERS）。",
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

/** 書き終えた後に、元の DM を置き換える文（ボタンは消す） */
export function continuedText(issue: number, wait: WaitKind, slackId: string): string {
  return `#${issue} の ${releaseLabel(wait)} を外し、続けるよう頼みました（<@${slackId}>）`;
}

/** 押すと Worker の `POST /slack` に届く */
export type ActionButton = {
  type: "button";
  text: { type: "plain_text"; text: string };
  action_id: string;
  value: string;
  style?: "primary";
};

/** 人が外すと続く人の番だけに出す（Approve 待ち・外して続かない理由には出さない） */
function continueButton(input: DmInput): ActionButton | null {
  const wait = input.reason === "approval" ? null : releaseKindOf(input.reason);
  if (wait === null || input.entry === undefined) return null;
  return {
    type: "button",
    text: { type: "plain_text", text: "答えた・続ける" },
    action_id: CONTINUE_ACTION_ID,
    value: continueValue({ issue: input.issue, entry: input.entry, wait }),
    style: "primary",
  };
}

/** 答え待ちだけに出す。押すと入力欄が開き、答えを Issue のコメントにする（「まだ続けない」を選ばなければ、needs:answer も外す） */
function answerButton(input: DmInput): ActionButton | null {
  if (input.reason !== "answer" || input.entry === undefined) return null;
  return {
    type: "button",
    text: { type: "plain_text", text: "答える" },
    action_id: ANSWER_ACTION_ID,
    value: answerValue({
      issue: input.issue,
      entry: input.entry,
      comment: input.commentId ?? null,
    }),
  };
}

/** 「答える」と同じ DM に出す。押すと、Claude のセッションに貼る文を押した人にだけ見せる（GitHub にも D1 にも書かない） */
function consultButton(input: DmInput): ActionButton | null {
  if (input.reason !== "answer" || input.entry === undefined) return null;
  return {
    type: "button",
    text: { type: "plain_text", text: "相談の文を出す" },
    action_id: CONSULT_ACTION_ID,
    value: consultValue({ issue: input.issue, entry: input.entry }),
  };
}

/** DM の「答える」「答えた・続ける」「相談の文を出す」のボタン（出すものだけ） */
export const actionButtons = (input: DmInput): ActionButton[] =>
  [answerButton(input), continueButton(input), consultButton(input)].filter((b) => b !== null);
