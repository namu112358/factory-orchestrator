/** 「答える」の入力欄と答えのコメントの判定。ID・ログイン名はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseQuestions, questionMark } from "../../src/slack/core/questions.ts";
import {
  type ActionButton,
  ANSWER_ACTION_ID,
  type DmInput,
  isSlackContinue,
  parseAnswerValue,
} from "../../src/slack/core/slack-action.ts";
import {
  ANSWER_CALLBACK_ID,
  answerComment,
  answerPress,
  answerView,
  continueOfAnswer,
  isSlackAnswer,
  readSubmission,
  slackAnswer,
  type AnswerMeta,
  type SlackAnswer,
  type Submission,
} from "../../src/slack/core/slack-answer.ts";
import { dmBlocks } from "../../src/slack/core/slack.ts";

const MIXED = [
  questionMark(2),
  "決めてほしいことが 2 つあります。",
  "",
  "### 1. 置き場はどちらにしますか",
  "",
  "- 新しいファイル",
  "- 今のファイル",
  "  - 字下げした補足は選択肢にしない",
  "",
  "補足: 行の上限があります。",
  "",
  "### 2. ほかに気をつけることはありますか",
  "",
  "```",
  "- コードの中の箇条書きは選択肢にしない",
  "### 9. コードの中の見出しも問いにしない",
  "```",
].join("\n");

describe("parseQuestions（問いのコメントの形）", () => {
  it("隠しの印・見出し・その下の箇条書きを読み、補足・字下げ・コードの中は読み飛ばす", () => {
    assert.deepEqual(parseQuestions(MIXED), [
      { number: 1, text: "置き場はどちらにしますか", choices: ["新しいファイル", "今のファイル"] },
      { number: 2, text: "ほかに気をつけることはありますか", choices: [] },
    ]);
  });

  it("印が無い・見出しが 1 つも無い・同じ番号が 2 つあるコメントは読めない（null）", () => {
    assert.equal(parseQuestions(MIXED.replace(questionMark(2), "")), null);
    assert.equal(parseQuestions(`${questionMark(1)}\n問いを書き忘れました。\n- 案`), null);
    assert.equal(parseQuestions(`${questionMark(1)}\n### 1. 一つめ\n### 1. もう一つ`), null);
    assert.equal(parseQuestions(`前置き\n${MIXED}`), null);
  });
});

const META: AnswerMeta = {
  issue: 12,
  entry: "e-12",
  comment: 99,
  responseUrl: "https://hooks.slack.com/actions/T0/1/test",
  channel: "D0AAAAAAA",
  ts: "1.000100",
};

type Block = Record<string, unknown> & { type: string; block_id?: string };

const blocksOf = (questions: Parameters<typeof answerView>[1]) =>
  answerView(META, questions).blocks as Block[];

const inputs = (blocks: Block[]) => blocks.filter((b) => b.type === "input");

const radioOptions = (block: Block | undefined) =>
  (block?.["element"] as { options: { text: { text: string }; value: string }[] } | undefined)
    ?.options ?? [];

describe("answerView（入力欄の中身）", () => {
  it("選択肢のある問いはラジオボタンと自由記述の欄、無い問いは自由記述の欄だけ（どれも任意）", () => {
    const blocks = blocksOf(parseQuestions(MIXED));
    const ids = inputs(blocks).map((b) => b.block_id);
    assert.deepEqual(ids, ["q1:choice", "q1:text", "q2:text", "hold"]);
    assert.ok(inputs(blocks).every((b) => b["optional"] === true));
    assert.deepEqual(
      radioOptions(inputs(blocks)[0]).map((o) => [o.text.text, o.value]),
      [
        ["新しいファイル", "0"],
        ["今のファイル", "1"],
      ],
    );
    const view = answerView(META, parseQuestions(MIXED));
    assert.equal(view.callback_id, ANSWER_CALLBACK_ID);
    assert.deepEqual(JSON.parse(view.private_metadata), META);
    assert.ok("submit" in view);
  });

  it("形の合わないコメント・comment_id が無い（問いが null）ときは、自由記述の欄 1 つだけ", () => {
    assert.deepEqual(
      inputs(blocksOf(null)).map((b) => b.block_id),
      ["free:text", "hold"],
    );
  });

  it("選択肢が 10 個を超える問いは、選択肢を問いの文の下に並べ、自由記述の欄だけにする", () => {
    const choices = Array.from({ length: 11 }, (_, i) => `案 ${i + 1}`);
    const blocks = blocksOf([{ number: 1, text: "どれにしますか", choices }]);
    assert.deepEqual(
      inputs(blocks).map((b) => b.block_id),
      ["q1:text", "hold"],
    );
    const section = JSON.stringify(blocks);
    assert.match(section, /案 11/u);
  });

  it("75 字を超える選択肢は、ラジオボタンの文を 75 字に切る（値は順番のまま）", () => {
    const long = "あ".repeat(80);
    const blocks = blocksOf([{ number: 3, text: "長い", choices: [long, "短い"] }]);
    const [first] = radioOptions(inputs(blocks)[0]);
    assert.equal([...(first?.text.text ?? "")].length, 75);
    assert.ok(first?.text.text.endsWith("…"));
    assert.equal(first?.value, "0");
  });

  it("問いが多くブロックの上限（100）に収まらないときは、自由記述の欄 1 つだけ", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      number: i + 1,
      text: `問い ${i + 1}`,
      choices: ["はい", "いいえ"],
    }));
    const blocks = blocksOf(many);
    assert.ok(blocks.length <= 100);
    assert.deepEqual(
      inputs(blocks).map((b) => b.block_id),
      ["free:text", "hold"],
    );
  });

  it("どの形にも、既定で外れた「まだ続けない」のチェックを最後に置く", () => {
    for (const blocks of [blocksOf(parseQuestions(MIXED)), blocksOf(null)]) {
      const hold = inputs(blocks).at(-1);
      const element = hold?.["element"] as {
        type: string;
        options: { value: string }[];
        initial_options?: unknown;
      };
      assert.equal(hold?.block_id, "hold");
      assert.equal(element.type, "checkboxes");
      assert.deepEqual(
        element.options.map((o) => o.value),
        ["hold"],
      );
      assert.equal(element.initial_options, undefined);
    }
  });

  it("問いの文の <・>・& は逃がす（メンションを効かせない）", () => {
    const text = JSON.stringify(blocksOf([{ number: 1, text: "<!channel> & co", choices: [] }]));
    assert.match(text, /&lt;!channel&gt; &amp; co/u);
  });
});

type Values = Record<string, Record<string, unknown>>;

const submission = (values: Values, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "view_submission",
    user: { id: "U0AAAAAAA" },
    view: {
      id: "V0AAAAAAA",
      callback_id: ANSWER_CALLBACK_ID,
      private_metadata: JSON.stringify(META),
      state: { values },
      ...over,
    },
  });

const radio = (value: string | null) => ({
  choice: {
    type: "radio_buttons",
    selected_option: value === null ? null : { text: {}, value },
  },
});
const text = (value: string | null) => ({ text: { type: "plain_text_input", value } });

describe("readSubmission（入力欄の送り）", () => {
  it("選択肢だけ・自由記述だけ・両方の答えを、問いの番号ごとに読む（何も入れていない問いは落とす）", () => {
    const read = readSubmission(
      submission({
        "q1:choice": radio("1"),
        "q1:text": text(null),
        "q2:text": text("  書いた  "),
        "q3:choice": radio("0"),
        "q3:text": text("両方"),
        "q4:text": text("   "),
      }),
    ) as Submission;
    assert.deepEqual(read.answers, [
      { number: 1, choice: 1, text: null },
      { number: 2, choice: null, text: "書いた" },
      { number: 3, choice: 0, text: "両方" },
    ]);
    assert.equal(read.viewId, "V0AAAAAAA");
    assert.deepEqual(read.meta, META);
    assert.equal(read.hold, false);
  });

  it("「まだ続けない」を選んだ送りは hold。チェックの欄は答えに数えない", () => {
    const checked = (selected: { value: string }[]) => ({
      hold: { hold: { type: "checkboxes", selected_options: selected } },
    });
    const read = readSubmission(
      submission({ "q1:text": text("書いた"), ...checked([{ value: "hold" }]) }),
    ) as Submission;
    assert.equal(read.hold, true);
    assert.deepEqual(read.answers, [{ number: 1, choice: null, text: "書いた" }]);
    const unchecked = readSubmission(
      submission({ "q1:text": text("書いた"), ...checked([]) }),
    ) as Submission;
    assert.equal(unchecked.hold, false);
    const only = readSubmission(
      submission({ "q1:text": text(null), ...checked([{ value: "hold" }]) }),
    );
    assert.equal((only as { kind?: string }).kind, "invalid");
  });

  it("配る前に開いた入力欄（DM の channel・ts が無い）の送りも読み、DM は null", () => {
    const { channel: _c, ts: _t, ...old } = META;
    const read = readSubmission(
      submission({ "q1:text": text("書いた") }, { private_metadata: JSON.stringify(old) }),
    ) as Submission;
    assert.deepEqual(read.meta, { ...old, channel: null, ts: null });
  });

  it("どの問いにも何も入れていない送りは、入力欄の誤り（閉じない）", () => {
    const read = readSubmission(submission({ "q1:choice": radio(null), "q1:text": text("") }));
    assert.deepEqual(read, {
      kind: "invalid",
      errors: { "q1:text": "どれかの問いに、選ぶか書くかしてください。" },
    });
  });

  it("書いた文が合わせて長すぎる送りは、入力欄の誤り", () => {
    const values: Values = {};
    for (let i = 1; i <= 7; i++) values[`q${i}:text`] = text("あ".repeat(3000));
    assert.equal((readSubmission(submission(values)) as { kind?: string }).kind, "invalid");
  });

  it("ほかの入力欄・形の合わない値・読めない private_metadata は null", () => {
    assert.equal(readSubmission(submission({}, { callback_id: "other" })), null);
    assert.equal(readSubmission(submission({}, { private_metadata: "{" })), null);
    assert.equal(readSubmission("{"), null);
    assert.equal(readSubmission(null), null);
  });
});

const item = (answers: SlackAnswer["answers"], hold = false): SlackAnswer =>
  slackAnswer(
    {
      user: "U0AAAAAAA",
      viewId: "V0AAAAAAA",
      meta: META,
      answers,
      firstBlock: "q1:text",
      hold,
    },
    "alice",
  );

describe("answerComment（答えのコメント）", () => {
  it("答えた人のログイン名・問いの番号・切る前の選択肢の文・書いた文（引用）・押しの鍵を入れる", () => {
    const long = "い".repeat(80);
    const questions = [
      { number: 1, text: "一つめ", choices: ["短い", long] },
      { number: 2, text: "二つめ", choices: [] },
    ];
    const body = answerComment(
      item([
        { number: 1, choice: 1, text: "理由です\n### 2. 偽の見出し" },
        { number: 2, choice: null, text: "書いただけ" },
      ]),
      questions,
    );
    assert.equal(
      body,
      [
        "<!-- routines-metrics:slack-answer key=answer:V0AAAAAAA -->",
        "alice が Slack で答えました。",
        "",
        "### 1.",
        `選んだもの: ${long}`,
        "",
        "> 理由です",
        "> ### 2. 偽の見出し",
        "",
        "### 2.",
        "> 書いただけ",
      ].join("\n"),
    );
  });

  it("問いを読み直せなかったときは、選んだ選択肢の順番を書く。まとめて書いた答えは「答え」の見出し", () => {
    const body = answerComment(
      item([
        { number: null, choice: null, text: "まとめて" },
        { number: 1, choice: 0, text: null },
      ]),
      null,
    );
    assert.match(body, /### 答え\n> まとめて/u);
    assert.match(body, /### 1\.\n選んだもの: （1 番めの選択肢。/u);
  });
});

describe("キューの件と押し", () => {
  it("slackAnswer の件はスキーマに合い、答えが無い・形の違う件は合わない", () => {
    const ok = item([{ number: 1, choice: 0, text: null }]);
    assert.equal(isSlackAnswer(ok), true);
    assert.equal(ok.key, "answer:V0AAAAAAA");
    assert.equal(isSlackAnswer({ ...ok, answers: [] }), false);
    assert.equal(isSlackAnswer({ ...ok, answers: [{ number: 1, choice: 10, text: null }] }), false);
    assert.equal(isSlackAnswer({ ...ok, responseUrl: "https://example.com/" }), false);
    const { release: _r, channel: _c, ts: _t, ...old } = ok;
    assert.equal(isSlackAnswer(old), true);
  });

  it("「まだ続けない」でなければ release。外す件は、DM の「答えた・続ける」と同じ鍵と DM を持つ", () => {
    const go = item([{ number: 1, choice: 0, text: null }]);
    assert.equal(go.release, true);
    assert.equal(item([{ number: 1, choice: 0, text: null }], true).release, false);
    assert.deepEqual(continueOfAnswer(go), {
      kind: "slack-continue",
      issue: 12,
      entry: "e-12",
      wait: "answer",
      key: "e-12:answer",
      user: "U0AAAAAAA",
      responseUrl: META.responseUrl,
      channel: "D0AAAAAAA",
      ts: "1.000100",
    });
    assert.equal(isSlackContinue(continueOfAnswer(go)), true);
  });

  it("「答える」の押しは、trigger_id と value が読めるときだけ受ける", () => {
    const value = JSON.stringify({ issue: 12, entry: "e-12", comment: null });
    const payload = (over: Record<string, unknown> = {}) =>
      JSON.stringify({
        type: "block_actions",
        user: { id: "U0AAAAAAA" },
        actions: [{ action_id: ANSWER_ACTION_ID, value }],
        trigger_id: "1.2.abc",
        channel: { id: "D0AAAAAAA" },
        container: { message_ts: "1.000100" },
        ...over,
      });
    assert.deepEqual(answerPress(payload()), {
      user: "U0AAAAAAA",
      value: { issue: 12, entry: "e-12", comment: null },
      triggerId: "1.2.abc",
      responseUrl: null,
      channel: "D0AAAAAAA",
      ts: "1.000100",
    });
    assert.equal(answerPress(payload({ trigger_id: undefined })), null);
    assert.equal(answerPress(payload({ actions: [{ action_id: "other", value }] })), null);
  });
});

describe("dmBlocks の「答える」のボタン", () => {
  const base: DmInput = {
    repository: "test-owner/test-repo",
    issue: 12,
    title: "題",
    reason: "answer",
    pr: null,
    entry: "e-12",
    commentId: 99,
  };
  const answerButtons = (input: DmInput) =>
    dmBlocks(input).flatMap((b) =>
      b.type === "actions"
        ? b.elements.filter(
            (e): e is ActionButton => "action_id" in e && e.action_id === ANSWER_ACTION_ID,
          )
        : [],
    );

  it("答え待ちの DM には、問いのコメントの番号を value に入れた「答える」を「答えた・続ける」の隣に置く", () => {
    const [button, ...rest] = answerButtons(base);
    assert.equal(rest.length, 0);
    assert.equal(button?.text.text, "答える");
    assert.deepEqual(parseAnswerValue(button?.value ?? ""), {
      issue: 12,
      entry: "e-12",
      comment: 99,
    });
    const actions = dmBlocks(base).find((b) => b.type === "actions");
    const labels = actions?.type === "actions" ? actions.elements.map((e) => e.text.text) : [];
    assert.deepEqual(labels.slice(0, 2), ["答える", "答えた・続ける"]);
    const { commentId: _c, ...noComment } = base;
    assert.equal(parseAnswerValue(answerButtons(noComment)[0]?.value ?? "")?.comment, null);
  });

  it("答え待ちでない DM・入りの id が無いときは「答える」が無い", () => {
    assert.deepEqual(answerButtons({ ...base, reason: "help" }), []);
    const { entry: _e, ...noEntry } = base;
    assert.deepEqual(answerButtons(noEntry), []);
  });
});
