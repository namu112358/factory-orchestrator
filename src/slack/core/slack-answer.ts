/**
 * 「答える」のボタンの入力欄（モーダル）と、答えのコメント（docs/runbooks/slack.md）。
 * 選んだ選択肢は番号（問いの中の順番）だけを運び、文は書くときに問いのコメントから引き直す（D1・キューに選択肢の文を残さない）
 */
import * as v from "valibot";

import { intAtLeast, nonEmptyText, positiveInt, record } from "../../flow/core/schema.ts";
import { escapeSlack } from "./mrkdwn.ts";
import type { Question } from "./questions.ts";
import {
  actionKey,
  ANSWER_ACTION_ID,
  type AnswerValue,
  parseAnswerValue,
  readBlockActions,
  RESPONSE_URL,
  SLACK_ID,
  type SlackContinue,
} from "./slack-action.ts";
import { MAX_SECTION_TEXT } from "./slack.ts";

export const ANSWER_CALLBACK_ID = "factory-answer";

/** Slack の上限: 1 つのラジオボタンの選択肢の数・選択肢の文・入力欄のブロック・入力欄の字数 */
const MAX_RADIO_OPTIONS = 10;
const MAX_OPTION_TEXT = 75;
const MAX_VIEW_BLOCKS = 100;
const MAX_INPUT_TEXT = 3000;
/** キューの 1 件（128 KB）と GitHub のコメント（65,536 字）に収める */
const MAX_ANSWER_TEXT = 20_000;
const MAX_COMMENT = 60_000;

const CHOICE = "choice";
const TEXT = "text";
const FREE_BLOCK = "free:text";
const HOLD = "hold";

/** 押しを受けて入力欄を開くもの（trigger_id は 3 秒で切れる。`channel`・`ts` は押した DM） */
export type AnswerPress = {
  user: string;
  value: AnswerValue;
  triggerId: string;
  responseUrl: string | null;
  channel: string | null;
  ts: string | null;
};

export function answerPress(payload: string | null): AnswerPress | null {
  const p = readBlockActions(payload);
  const action = p?.actions.find((a) => a.action_id === ANSWER_ACTION_ID);
  const value = action?.value === undefined ? null : parseAnswerValue(action.value);
  if (p === null || value === null || p.trigger_id === undefined) return null;
  return {
    user: p.user.id,
    value,
    triggerId: p.trigger_id,
    responseUrl: p.response_url ?? null,
    channel: p.channel?.id ?? null,
    ts: p.container?.message_ts ?? null,
  };
}

const DM_CHANNEL = v.nullable(SLACK_ID);
const DM_TS = v.nullable(nonEmptyText(64));

const MetaSchema = record({
  issue: positiveInt,
  entry: nonEmptyText(200),
  comment: v.nullable(positiveInt),
  responseUrl: v.nullable(RESPONSE_URL),
  // 配る前に開いた入力欄には無い
  channel: v.optional(DM_CHANNEL, null),
  ts: v.optional(DM_TS, null),
});

/** 入力欄の private_metadata（3,000 字まで。押した人には見えず、送りにそのまま返る） */
export type AnswerMeta = v.InferOutput<typeof MetaSchema>;

export const answerMeta = (press: AnswerPress): AnswerMeta => ({
  ...press.value,
  responseUrl: press.responseUrl,
  channel: press.channel,
  ts: press.ts,
});

const plain = (text: string) => ({ type: "plain_text" as const, text });
const mrkdwn = (text: string) => ({ type: "mrkdwn" as const, text });

/** サロゲートの組を割らずに max 字（… を含む）に切る */
function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

type Block = Record<string, unknown>;

function modal(meta: AnswerMeta, blocks: Block[], submit: boolean) {
  return {
    type: "modal" as const,
    callback_id: ANSWER_CALLBACK_ID,
    title: plain(`#${meta.issue} に答える`),
    close: plain("閉じる"),
    ...(submit ? { submit: plain("送る") } : {}),
    private_metadata: JSON.stringify(meta),
    blocks,
  };
}

/** views.open で先に開く中身（GitHub を読む前。3 秒に間に合わせる） */
export const loadingView = (meta: AnswerMeta) =>
  modal(meta, [{ type: "section", text: plain("問いを読んでいます…") }], false);

const textInput = (blockId: string, label: string): Block => ({
  type: "input",
  block_id: blockId,
  optional: true,
  label: plain(label),
  element: {
    type: "plain_text_input",
    action_id: TEXT,
    multiline: true,
    max_length: MAX_INPUT_TEXT,
  },
});

function questionBlocks(q: Question): Block[] {
  const head = `*${q.number}. ${escapeSlack(q.text)}*`;
  const radio = q.choices.length > 0 && q.choices.length <= MAX_RADIO_OPTIONS;
  const listed = radio ? head : [head, ...q.choices.map((c) => `• ${escapeSlack(c)}`)].join("\n");
  const blocks: Block[] = [{ type: "section", text: mrkdwn(cut(listed, MAX_SECTION_TEXT)) }];
  if (radio) {
    blocks.push({
      type: "input",
      block_id: `q${q.number}:${CHOICE}`,
      optional: true,
      label: plain("選ぶ"),
      element: {
        type: "radio_buttons",
        action_id: CHOICE,
        options: q.choices.map((c, i) => ({
          text: plain(cut(c, MAX_OPTION_TEXT)),
          value: String(i),
        })),
      },
    });
  }
  blocks.push(textInput(`q${q.number}:${TEXT}`, "書く"));
  return blocks;
}

const NOTE =
  "答えは Issue のコメントになり、needs:answer を外して続けさせます。答えを後で書き足すときは「まだ続けない」を選んでください。";

const holdInput: Block = {
  type: "input",
  block_id: HOLD,
  optional: true,
  label: plain("続けるか"),
  element: {
    type: "checkboxes",
    action_id: HOLD,
    options: [
      {
        text: plain("まだ続けない"),
        description: plain("コメントを書くだけにし、needs:answer を外さない"),
        value: HOLD,
      },
    ],
  },
};

function freeBlocks(): Block[] {
  return [
    { type: "context", elements: [mrkdwn(NOTE)] },
    { type: "section", text: plain("問いを読み取れなかったので、まとめて書いてください。") },
    textInput(FREE_BLOCK, "答え"),
    holdInput,
  ];
}

/**
 * 問いごとに、問いの文・ラジオボタン（選択肢が 1〜10 個のとき）・自由記述の欄。選択肢が 10 個を超える問いは、選択肢を問いの文の下に
 * 並べ、自由記述の欄だけにする。問いを読めない・ブロックの上限に収まらないときは、自由記述の欄 1 つだけにする
 */
export function answerView(meta: AnswerMeta, questions: readonly Question[] | null) {
  if (questions === null) return modal(meta, freeBlocks(), true);
  const blocks: Block[] = [
    { type: "context", elements: [mrkdwn(NOTE)] },
    ...questions.flatMap(questionBlocks),
    holdInput,
  ];
  return modal(meta, blocks.length <= MAX_VIEW_BLOCKS ? blocks : freeBlocks(), true);
}

const StateValueSchema = v.object({
  value: v.optional(v.nullable(v.string())),
  selected_option: v.optional(v.nullable(v.object({ value: v.string() }))),
  selected_options: v.optional(v.nullable(v.array(v.object({ value: v.string() })))),
});

const ViewSubmissionSchema = v.object({
  type: v.literal("view_submission"),
  user: v.object({ id: SLACK_ID }),
  view: v.object({
    id: v.pipe(v.string(), v.regex(/^[A-Z0-9]{2,64}$/u)),
    callback_id: v.literal(ANSWER_CALLBACK_ID),
    private_metadata: v.string(),
    state: v.object({
      values: v.record(v.string(), v.record(v.string(), StateValueSchema)),
    }),
  }),
});

const AnswerSchema = record({
  /** 問いの番号。問いを読めずにまとめて書いたときは null */
  number: v.nullable(intAtLeast(0)),
  /** 選んだ選択肢の、問いの中の順番（0 から） */
  choice: v.nullable(v.pipe(intAtLeast(0), v.maxValue(MAX_RADIO_OPTIONS - 1))),
  text: v.nullable(nonEmptyText(MAX_INPUT_TEXT)),
});

type Answer = v.InferOutput<typeof AnswerSchema>;

/** firstBlock: 入力欄の誤りを出す欄（送った後に断るとき）。hold: 「まだ続けない」を選んだ */
export type Submission = {
  user: string;
  viewId: string;
  meta: AnswerMeta;
  answers: Answer[];
  firstBlock: string;
  hold: boolean;
};

/** 入力欄の誤りとして、閉じずに出す文（block_id → 文） */
export type SubmissionError = { kind: "invalid"; errors: Record<string, string> };

const BLOCK = /^(?:q(\d{1,4})|free):(choice|text)$/u;

type StateValue = v.InferOutput<typeof StateValueSchema>;

function pickedChoice(state: StateValue | undefined): number | null {
  const picked = Number(state?.selected_option?.value ?? Number.NaN);
  return Number.isInteger(picked) && picked >= 0 && picked < MAX_RADIO_OPTIONS ? picked : null;
}

function writtenText(state: StateValue | undefined): string | null {
  const text = state?.value?.trim() ?? "";
  return text.length > 0 ? text.slice(0, MAX_INPUT_TEXT) : null;
}

/** 問いの番号ごとにまとめ、選びも書きもしていない問いは落とす（問いを読めずにまとめて書いた答えを先に） */
function answersOf(values: Record<string, Record<string, StateValue>>): Answer[] {
  const byNumber = new Map<number | null, Answer>();
  for (const [blockId, actions] of Object.entries(values)) {
    const m = BLOCK.exec(blockId);
    if (!m) continue;
    const number = m[1] === undefined ? null : Number(m[1]);
    const answer = byNumber.get(number) ?? { number, choice: null, text: null };
    if (m[2] === CHOICE) answer.choice = pickedChoice(actions[CHOICE]);
    else answer.text = writtenText(actions[TEXT]);
    byNumber.set(number, answer);
  }
  return [...byNumber.values()]
    .filter((a) => a.choice !== null || a.text !== null)
    .sort((a, b) => (a.number ?? -1) - (b.number ?? -1));
}

/**
 * form の `payload` の JSON を、この入力欄の送り（view_submission）として読む。ほかの種類・ほかの入力欄・形の合わない値は null。
 * どの問いにも何も入れていない・合わせて長すぎる送りは、入力欄の誤り（閉じない）
 */
export function readSubmission(payload: string | null): Submission | SubmissionError | null {
  if (payload === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    return null;
  }
  const parsed = v.safeParse(ViewSubmissionSchema, json);
  if (!parsed.success) return null;
  const { view, user } = parsed.output;
  let metaJson: unknown;
  try {
    metaJson = JSON.parse(view.private_metadata);
  } catch {
    return null;
  }
  const meta = v.safeParse(MetaSchema, metaJson);
  if (!meta.success) return null;
  const blockIds = Object.keys(view.state.values).filter((id) => BLOCK.test(id));
  const first = blockIds.find((id) => id.endsWith(`:${TEXT}`)) ?? blockIds[0] ?? FREE_BLOCK;
  const answers = answersOf(view.state.values);
  if (answers.length === 0) {
    return { kind: "invalid", errors: { [first]: "どれかの問いに、選ぶか書くかしてください。" } };
  }
  const total = answers.reduce((n, a) => n + (a.text?.length ?? 0), 0);
  if (total > MAX_ANSWER_TEXT) {
    return {
      kind: "invalid",
      errors: {
        [first]: `書いた文は、合わせて ${MAX_ANSWER_TEXT.toLocaleString("en-US")} 字までです。`,
      },
    };
  }
  const hold = (view.state.values[HOLD]?.[HOLD]?.selected_options ?? []).some(
    (o) => o.value === HOLD,
  );
  return { user: user.id, viewId: view.id, meta: meta.output, answers, firstBlock: first, hold };
}

const SlackAnswerSchema = record({
  kind: v.literal("slack-answer"),
  issue: positiveInt,
  entry: nonEmptyText(200),
  comment: v.nullable(positiveInt),
  key: nonEmptyText(80),
  user: SLACK_ID,
  login: nonEmptyText(100),
  responseUrl: v.nullable(RESPONSE_URL),
  answers: v.pipe(v.array(AnswerSchema), v.minLength(1)),
  // 配る前に積んだ件には無い（無ければ外さない。前と同じ）
  release: v.optional(v.boolean()),
  channel: v.optional(DM_CHANNEL),
  ts: v.optional(DM_TS),
});

/** GITHUB_SYNC_QUEUE に積む「答える」の送り */
export type SlackAnswer = v.InferOutput<typeof SlackAnswerSchema>;

export function isSlackAnswer(x: unknown): x is SlackAnswer {
  return v.is(SlackAnswerSchema, x);
}

/** 押しの鍵は入力欄ごと（view.id）。同じ送りが 2 回届いても 1 つ。開き直した入力欄からの送りは、書き足しとして別に書く */
const answerKey = (viewId: string): string => `answer:${viewId}`;

export function slackAnswer(s: Submission, login: string): SlackAnswer {
  return {
    kind: "slack-answer",
    issue: s.meta.issue,
    entry: s.meta.entry,
    comment: s.meta.comment,
    key: answerKey(s.viewId),
    user: s.user,
    login,
    responseUrl: s.meta.responseUrl,
    answers: s.answers,
    release: !s.hold,
    channel: s.meta.channel,
    ts: s.meta.ts,
  };
}

/**
 * 答えを書けた後に、needs:answer を外す「答えた・続ける」の押しとして積むもの。鍵は DM の「答えた・続ける」と同じなので、
 * 同じ送りが 2 回届いても・後で DM のボタンを押しても、外すのは 1 回
 */
export function continueOfAnswer(a: SlackAnswer): SlackContinue {
  const value = { issue: a.issue, entry: a.entry, wait: "answer" as const };
  return {
    kind: "slack-continue",
    ...value,
    key: actionKey(value),
    user: a.user,
    responseUrl: a.responseUrl,
    channel: a.channel ?? null,
    ts: a.ts ?? null,
  };
}

const quote = (text: string): string =>
  text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

function choiceText(a: Answer, questions: readonly Question[] | null): string | null {
  if (a.choice === null) return null;
  const q = questions?.find((x) => x.number === a.number);
  return (
    q?.choices[a.choice] ?? `（${a.choice + 1} 番めの選択肢。問いのコメントを読み直せませんでした）`
  );
}

/**
 * 答えのコメントの文。書いた文は引用にする（見出しなどが答えの形を崩さないため）。選んだ選択肢は、書くときに読み直した問いから
 * 切る前の文を引く。隠しの印に押しの鍵を入れる
 */
export function answerComment(a: SlackAnswer, questions: readonly Question[] | null): string {
  const lines = [
    `<!-- routines-metrics:slack-answer key=${a.key} -->`,
    `${a.login} が Slack で答えました。`,
  ];
  for (const answer of a.answers) {
    lines.push("", answer.number === null ? "### 答え" : `### ${answer.number}.`);
    const chosen = choiceText(answer, questions);
    if (chosen !== null) lines.push(`選んだもの: ${chosen}`);
    if (answer.text !== null) lines.push(...(chosen === null ? [] : [""]), quote(answer.text));
  }
  const body = lines.join("\n");
  return body.length <= MAX_COMMENT
    ? body
    : `${cut(body, MAX_COMMENT)}\n\n（長すぎるので切りました）`;
}

export const ANSWER_TEXT = {
  written:
    "答えを Issue のコメントに書きました。続けさせるときは「答えた・続ける」を押してください。",
  continued: "答えを Issue のコメントに書き、needs:answer を外すよう頼みました。",
  "cannot-continue":
    "答えを Issue のコメントに書きましたが、needs:answer を外すよう頼めませんでした。「答えた・続ける」を押してください。",
  "cannot-open": "入力欄を開けませんでした。少し待ってから押し直すか、GitHub で答えてください。",
  "unknown-user":
    "あなたの Slack のアカウントが、GitHub のログイン名に結ばれていません（SLACK_USERS）。",
} as const;
