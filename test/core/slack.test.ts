/**
 * 人の番を Slack で知らせる判定と文面。値はすべて作り物（本物の ID・ログイン名ではない）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { initialState } from "../../src/director/core/gate.ts";
import type { HumanReason, IssueState } from "../../src/flow/core/types.ts";
import {
  ACTION_TEXT,
  classifySlack,
  commentBody,
  digest,
  digestChannel,
  digestId,
  digestText,
  digestWanted,
  dmBlocks,
  dmText,
  entryIdOf,
  escapeSlack,
  formatAge,
  issueMeta,
  issueMetas,
  isSlackNotice,
  longestWait,
  MAX_DIGEST_ITEMS,
  MAX_SECTION_TEXT,
  noticeResult,
  parseSlackUsers,
  QUESTION_HEAD,
  QUESTION_MORE,
  questionText,
  queueLine,
  queueStats,
  REASON_TEXT,
  remindId,
  restDmText,
  SLACK_MAX_ATTEMPTS,
  slackError,
  slackMessageRef,
  slackUsersBroken,
  type HumanEntry,
  type IssueMeta,
  type QueueStats,
} from "../../src/slack/core/slack.ts";

const HOUR = 3_600_000;
const T = Date.UTC(2031, 0, 6, 9, 0);
const REPO = "test-owner/test-repo";

/** 通知の文の 1 行めの番号を、ブロックのリンクの形にしたもの */
const linked = (text: string, issue: number): string =>
  text.replace(`#${issue} `, `<https://github.com/${REPO}/issues/${issue}|#${issue}> `);

describe("設定の読み方", () => {
  it("SLACK_USERS は、ログイン名を小文字にそろえ、形の合う ID だけを残す", () => {
    const users = parseSlackUsers(
      JSON.stringify({ Alice: "U0AAAAAAA", bob: "W0BBBBBBB", carol: "not-an-id", dave: 5 }),
    );
    assert.deepEqual(
      [...users],
      [
        ["alice", "U0AAAAAAA"],
        ["bob", "W0BBBBBBB"],
      ],
    );
  });

  it("SLACK_USERS が空・読めない・配列なら、対応は無い", () => {
    assert.equal(parseSlackUsers("").size, 0);
    assert.equal(parseSlackUsers(undefined).size, 0);
    assert.equal(parseSlackUsers("{").size, 0);
    assert.equal(parseSlackUsers('["U0AAAAAAA"]').size, 0);
  });

  it("SLACK_USERS の設定の誤り（読めない・object でない・形の合わない組）を見分ける", () => {
    assert.equal(slackUsersBroken(undefined), false);
    assert.equal(slackUsersBroken(""), false);
    assert.equal(slackUsersBroken(JSON.stringify({ alice: "U0AAAAAAA" })), false);
    assert.equal(slackUsersBroken("{"), true);
    assert.equal(slackUsersBroken("[]"), true);
    assert.equal(slackUsersBroken(JSON.stringify({ alice: "alice" })), true);
  });

  it("SLACK_DIGEST_CHANNEL は、チャンネルの ID の形のときだけ使う", () => {
    assert.equal(digestChannel("C0CCCCCCC"), "C0CCCCCCC");
    assert.equal(digestChannel(" G0CCCCCCC "), "G0CCCCCCC");
    assert.equal(digestChannel(""), null);
    assert.equal(digestChannel("#general"), null);
    assert.equal(digestChannel(undefined), null);
  });
});

describe("Issue の姿", () => {
  it("担当者がいれば担当者、いなければ作った人を対応する人にする", () => {
    const assigned = issueMeta({
      number: 7,
      title: "題",
      state: "open",
      user: { login: "author" },
      assignees: [{ login: "alice" }, { login: "bob" }, { login: "alice" }],
      body: "本文は読まない",
    });
    assert.deepEqual(assigned, { issue: 7, title: "題", people: ["alice", "bob"], open: true });
    const unassigned = issueMeta({
      number: 8,
      title: "t",
      user: { login: "author" },
      assignees: [],
    });
    assert.deepEqual(unassigned?.people, ["author"]);
  });

  it("PR と、形の合わない行は捨てる。閉じた Issue は open が false", () => {
    assert.equal(issueMeta({ number: 9, pull_request: {} }), null);
    assert.equal(issueMeta({ title: "番号が無い" }), null);
    assert.equal(issueMeta({ number: 10, state: "closed" })?.open, false);
    assert.deepEqual(
      issueMetas([{ number: 1, title: "a" }, { number: 2, pull_request: {} }, null]).map(
        (m) => m.issue,
      ),
      [1],
    );
  });
});

describe("文面", () => {
  it("DM の文は、番号と題・理由・すること だけを入れ、URL の行は入れない", () => {
    const text = dmText({ repository: REPO, issue: 12, title: "直す", reason: "answer", pr: 34 });
    assert.equal(
      text,
      [
        "#12 直す",
        "人の番です（問いへの答え待ち）",
        "すること: Issue のコメントの問いに答え、答え終えたら needs:answer を外す",
      ].join("\n"),
    );
    assert.ok(!text.includes("https://"));
  });

  it("DM のブロックは、文の区画と、Issue のリンクのボタン（PR があるときだけ PR のボタン）", () => {
    const input = { repository: REPO, issue: 12, title: "直す", reason: "answer", pr: 34 } as const;
    assert.deepEqual(dmBlocks(input), [
      { type: "section", text: { type: "mrkdwn", text: linked(dmText(input), 12) } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Issue を開く" },
            url: `https://github.com/${REPO}/issues/12`,
          },
          {
            type: "button",
            text: { type: "plain_text", text: "PR を開く" },
            url: `https://github.com/${REPO}/pull/34`,
          },
        ],
      },
    ]);
    const noPr = dmBlocks({ ...input, pr: null });
    assert.deepEqual(
      noPr[1].type === "actions"
        ? noPr[1].elements.map((e) => [e.text.text, "url" in e ? e.url : null])
        : null,
      [["Issue を開く", `https://github.com/${REPO}/issues/12`]],
    );
  });

  it("問いの文があれば、文の区画の次に問いの区画を置く。通知の文（text）には入れない", () => {
    const input = {
      repository: REPO,
      issue: 12,
      title: "直す",
      reason: "answer",
      pr: null,
    } as const;
    const blocks = dmBlocks({ ...input, question: "どちらの形にしますか？" });
    assert.deepEqual(blocks.slice(0, 2), [
      { type: "section", text: { type: "mrkdwn", text: linked(dmText(input), 12) } },
      { type: "section", text: { type: "mrkdwn", text: `${QUESTION_HEAD}どちらの形にしますか？` } },
    ]);
    assert.equal(blocks[2].type, "actions");
    assert.ok(!dmText({ ...input, question: "どちらの形にしますか？" }).includes("どちら"));
    // 空白だけの文は出さない
    assert.equal(dmBlocks({ ...input, question: " \n " }).length, 2);
  });

  it("問いの文のメンションの形・リンクの形は、逃がして効かせない", () => {
    const text = questionText(
      "<!channel> <@U0AAAAAAA> <!here> <https://example.com|押す> & 答えて",
    );
    assert.equal(
      text,
      `${QUESTION_HEAD}&lt;!channel&gt; &lt;@U0AAAAAAA&gt; &lt;!here&gt; &lt;https://example.com|押す&gt; &amp; 答えて`,
    );
    assert.ok(!/<[!@h]/u.test(text ?? ""));
  });

  it("3,000 字を超える問いは、「続きは Issue」込みで上限に収まるよう切る", () => {
    const long = "あ".repeat(5000);
    const text = questionText(long) ?? "";
    assert.equal(text.length, MAX_SECTION_TEXT);
    assert.ok(text.startsWith(QUESTION_HEAD));
    assert.ok(text.endsWith(QUESTION_MORE));
    // ちょうど収まる文は切らない
    const fits = "い".repeat(MAX_SECTION_TEXT - QUESTION_HEAD.length);
    assert.equal(questionText(fits), QUESTION_HEAD + fits);
    assert.equal(questionText(`${fits}う`)?.endsWith(QUESTION_MORE), true);
  });

  it("切る位置は逃がす前の文で決め、逃がした記号やサロゲートの組の途中では切らない", () => {
    const room = MAX_SECTION_TEXT - QUESTION_HEAD.length - QUESTION_MORE.length;
    for (const pad of [0, 1, 2, 3, 4]) {
      const text = questionText("x".repeat(room - pad) + "&".repeat(10)) ?? "";
      assert.ok(text.length <= MAX_SECTION_TEXT, `pad ${pad}`);
      const kept = text.slice(QUESTION_HEAD.length, -QUESTION_MORE.length);
      assert.match(kept, /^x*(&amp;)*$/u, `pad ${pad}`);
    }
    const emoji = questionText("x".repeat(room - 1) + "😀".repeat(10)) ?? "";
    const kept = emoji.slice(QUESTION_HEAD.length, -QUESTION_MORE.length);
    assert.equal(kept, "x".repeat(room - 1));
  });

  it("コメントの答えは、そのリポジトリのその Issue のものだけ文を返す", () => {
    const at = (url: unknown, body: unknown = "問い") => ({ id: 9, issue_url: url, body });
    const api = "https://api.github.com/repos";
    assert.equal(commentBody(at(`${api}/${REPO}/issues/12`), REPO, 12), "問い");
    assert.equal(commentBody(at(`${api}/${REPO.toUpperCase()}/issues/12`), REPO, 12), "問い");
    assert.equal(commentBody(at(`${api}/${REPO}/issues/13`), REPO, 12), null);
    assert.equal(commentBody(at(`${api}/other/repo/issues/12`), REPO, 12), null);
    assert.equal(commentBody(at(`${api}/${REPO}/issues/120`), REPO, 12), null);
    assert.equal(commentBody(at("not a url"), REPO, 12), null);
    assert.equal(commentBody(at(`${api}/${REPO}/issues/12`, null), REPO, 12), null);
    assert.equal(commentBody(null, REPO, 12), null);
  });

  it("DM の知らせの問いのコメントの番号は、無いか 1 以上の整数", () => {
    const dm = { kind: "dm", id: "n-12", issue: 12, reason: "answer", pr: null };
    assert.ok(isSlackNotice({ ...dm, commentId: 9 }));
    for (const bad of [0, -1, 1.5, "9", null]) {
      assert.ok(!isSlackNotice({ ...dm, commentId: bad }), String(bad));
    }
  });

  it("列に戻っていない PR の理由（reopened）の文が、DM と毎時のまとめに出る。すること は DM に出る（Issue #225・#353・#460）", () => {
    const line = "係の PR が Mergify の列に戻っていない（開き直した・列から外れた）";
    assert.equal(REASON_TEXT.reopened, line);
    const dm = dmText({ repository: REPO, issue: 12, title: "直す", reason: "reopened", pr: 34 });
    assert.equal(dm.split("\n")[1], `人の番です（${line}）`);
    assert.equal(
      dm.split("\n")[2],
      "すること: PR のブランチに土台の最新を取り込むか、空でない commit を積む",
    );
    const d = digest(
      [{ issue: 12, reason: "reopened", since: T - 2 * HOUR }],
      [{ issue: 12, title: "直す", people: ["alice"], open: true }],
    );
    assert.ok(
      digestText(d, new Map(), REPO, T)
        .split("\n")
        .includes(`• <https://github.com/${REPO}/issues/12|#12> 直す（${line}・2 時間）`),
    );
    assert.ok(isSlackNotice({ kind: "dm", id: "n-12", issue: 12, reason: "reopened", pr: 34 }));
  });

  it("題のメンションや記号は効かせない。長い題は切る", () => {
    assert.equal(
      escapeSlack("<!channel> & <@U0AAAAAAA>"),
      "&lt;!channel&gt; &amp; &lt;@U0AAAAAAA&gt;",
    );
    const text = dmText({
      repository: REPO,
      issue: 1,
      title: "x".repeat(300),
      reason: "other",
      pr: null,
    });
    assert.ok(text.split("\n")[0].length < 120);
  });

  it("人待ちの再通知（Issue #197）は、24 時間たったことと理由を書く。項目が無ければ 1 通めの文", () => {
    const remind = dmText({
      repository: REPO,
      issue: 12,
      title: "直す",
      reason: "help",
      pr: 34,
      remind: true,
    });
    assert.deepEqual(remind.split("\n"), [
      "#12 直す",
      "人の番のまま 24 時間たちました（助けが要る）",
      `すること: ${ACTION_TEXT.help}`,
    ]);
    const first = dmText({ repository: REPO, issue: 12, title: "直す", reason: "help", pr: 34 });
    assert.equal(first.split("\n")[1], "人の番です（助けが要る）");
  });

  it("どの理由にも「すること」があり、DM の 3 行めに出る（Issue #353）", () => {
    for (const reason of Object.keys(REASON_TEXT) as HumanReason[]) {
      assert.ok(ACTION_TEXT[reason].length > 0, reason);
      const dm = dmText({ repository: REPO, issue: 12, title: "直す", reason, pr: null });
      assert.equal(dm.split("\n")[2], `すること: ${ACTION_TEXT[reason]}`, reason);
    }
  });

  it("合図が足りない（missing）の DM は、足りない合図と付け方を書く（Issue #353）", () => {
    const dm = dmText({ repository: REPO, issue: 12, title: "直す", reason: "missing", pr: null });
    assert.deepEqual(dm.split("\n").slice(1, 3), [
      "人の番です（続けるのに要る合図（status:ready と implement:auto）がそろっていない）",
      "すること: AI に続けさせるなら status:ready と implement:auto を付ける（整え直すなら refine）。人が進めるなら何もしない",
    ]);
  });

  it("人の番に入ってからの時間", () => {
    assert.equal(formatAge(5 * 60_000), "5 分");
    assert.equal(formatAge(3 * HOUR), "3 時間");
    assert.equal(formatAge(72 * HOUR), "3 日");
    assert.equal(formatAge(-1), "0 分");
  });
});

describe("DM のブロックの 1 行めのリンク", () => {
  it("DM のブロックの題は、記号を逃がしてメンションを効かせない", () => {
    const [section] = dmBlocks({
      repository: REPO,
      issue: 12,
      title: "<!channel> & <@U0AAAAAAA> <!here>",
      reason: "help",
      pr: null,
    });
    assert.ok(section.type === "section");
    const first = section.text.text.split("\n")[0];
    assert.equal(
      first,
      `<https://github.com/${REPO}/issues/12|#12> &lt;!channel&gt; &amp; &lt;@U0AAAAAAA&gt; &lt;!here&gt;`,
    );
    assert.ok(!/<[!@]/u.test(section.text.text));
  });

  it("DM のブロックの 1 行めの番号は Issue へのリンク。初めての DM も再通知も", () => {
    const input = { repository: REPO, issue: 12, title: "直す", reason: "help", pr: 34 } as const;
    for (const remind of [false, true]) {
      const [section] = dmBlocks({ ...input, remind });
      assert.ok(section.type === "section");
      assert.equal(
        section.text.text.split("\n")[0],
        `<https://github.com/${REPO}/issues/12|#12> 直す`,
        `remind=${remind}`,
      );
      assert.equal(section.text.text, linked(dmText({ ...input, remind }), 12));
    }
  });

  it("通知の文（dmText）の 1 行めは、リンクの記号を含まない", () => {
    for (const remind of [false, true]) {
      const first = dmText({
        repository: REPO,
        issue: 12,
        title: "直す",
        reason: "help",
        pr: 34,
        remind,
      }).split("\n")[0];
      assert.equal(first, "#12 直す");
      assert.ok(!/[<|>]/u.test(first));
    }
  });

  it("題に < > & | があっても、ブロックのリンクの部分は崩れない", () => {
    const [section] = dmBlocks({
      repository: REPO,
      issue: 12,
      title: "a|b <c> & d",
      reason: "help",
      pr: null,
    });
    assert.ok(section.type === "section");
    const first = section.text.text.split("\n")[0];
    assert.equal(first, `<https://github.com/${REPO}/issues/12|#12> a|b &lt;c&gt; &amp; d`);
    // リンクは 1 つだけで、題はその外にある
    assert.deepEqual(first.match(/<[^>]*>/gu), [`<https://github.com/${REPO}/issues/12|#12>`]);
  });
});

describe("毎時のまとめ", () => {
  const metas: IssueMeta[] = [
    { issue: 1, title: "一", people: ["alice"], open: true },
    { issue: 2, title: "二", people: ["bob"], open: true },
    { issue: 3, title: "三", people: ["alice", "bob"], open: true },
    { issue: 4, title: "四", people: ["alice"], open: false },
  ];
  const entries: HumanEntry[] = [
    { issue: 1, reason: "answer", since: T - 1 * HOUR },
    { issue: 2, reason: "help", since: T - 5 * HOUR },
    { issue: 3, reason: "approve", since: T - 3 * HOUR },
    { issue: 4, reason: "help", since: T - 9 * HOUR },
    { issue: 5, reason: "help", since: T - 9 * HOUR },
  ];

  it("人ごとにまとめ、人の中は古い順、人の並びはいちばん古い Issue の順。閉じた・姿の無い Issue は入れない", () => {
    const d = digest(entries, metas);
    assert.equal(d.count, 3);
    assert.deepEqual(
      d.groups.map((g) => [g.login, g.total, g.items.map((i) => i.issue)]),
      [
        ["bob", 2, [2, 3]],
        ["alice", 2, [3, 1]],
      ],
    );
  });

  it("0 件（人の番が無い・どれも閉じた）なら、件数は 0", () => {
    assert.equal(digest([], metas).count, 0);
    assert.equal(digest([entries[3]], metas).count, 0);
  });

  it("文面は、Slack の ID があればメンション、無ければログイン名。件数・番号・題・理由・時間", () => {
    const d = digest(entries, metas);
    const text = digestText(d, new Map([["alice", "U0AAAAAAA"]]), REPO, T);
    const lines = text.split("\n");
    assert.equal(lines[0], "人の番の Issue（3 件）");
    assert.ok(lines.includes("bob（2 件）"));
    assert.ok(lines.includes("<@U0AAAAAAA>（2 件）"));
    assert.ok(
      lines.includes(`• <https://github.com/${REPO}/issues/2|#2> 二（助けが要る・5 時間）`),
    );
    assert.ok(lines.indexOf("bob（2 件）") < lines.indexOf("<@U0AAAAAAA>（2 件）"));
  });

  it("1 人に出す Issue は上限まで。残りは件数だけ", () => {
    const many = Array.from({ length: MAX_DIGEST_ITEMS + 3 }, (_, i) => i + 1);
    const d = digest(
      many.map((issue) => ({ issue, reason: "help" as const, since: T - issue })),
      many.map((issue) => ({ issue, title: `t${issue}`, people: ["alice"], open: true })),
    );
    assert.equal(d.groups[0].total, MAX_DIGEST_ITEMS + 3);
    assert.equal(d.groups[0].items.length, MAX_DIGEST_ITEMS);
    assert.ok(digestText(d, new Map(), REPO, T).endsWith("• ほか 3 件"));
  });

  it("まとめの ID は時間帯で決まる", () => {
    assert.equal(digestId(T), "digest:2031-01-06T09:00:00.000Z");
  });
});

describe("待ちの列と枠（Issue #193）", () => {
  const metas: IssueMeta[] = [{ issue: 11, title: "十一", people: ["alice"], open: true }];
  const entries: HumanEntry[] = [{ issue: 11, reason: "help", since: T - HOUR }];
  const state = (issue: number, patch: Partial<IssueState>): IssueState => ({
    ...initialState(issue),
    ...patch,
  });
  const states: IssueState[] = [
    state(1, { turn: "ai" }),
    state(2, { turn: "ai", work: "refine" }),
    state(3, { turn: "outside", passed: false }),
    // Approve 待ち・人の番・終わりは枠を使わない
    state(4, { turn: "outside", passed: true }),
    state(5, { turn: "human" }),
    state(6, { turn: "done" }),
    state(7, { turn: "waiting", waitingSince: T - 80 * 60_000 }),
    state(8, { turn: "waiting", waitingSince: T - 10 * 60_000 }),
  ];
  const owners = new Map<number, string | null>([
    [1, "Bob"],
    [2, "alice"],
    [3, "bob"],
    [4, "alice"],
    [7, "carol"],
  ]);

  it("作業中・待ち・いちばん古い待ち・人ごとの使用数と上限を、関門と同じ数え方で数える", () => {
    const q = queueStats(states, owners, { perOwner: 3, total: 10 });
    assert.deepEqual(q, {
      working: 3,
      waiting: 2,
      oldestWaitingSince: T - 80 * 60_000,
      owners: [
        { login: "alice", used: 1, limit: 3 },
        { login: "Bob", used: 2, limit: 3 },
      ],
      total: 10,
    });
    assert.equal(longestWait(q, T), 80 * 60_000);
  });

  it("リファインメントの枠を分けるときは、種類ごとに数える。持ち主の分からないものは最後にまとめる", () => {
    const q = queueStats([...states, state(9, { turn: "ai" })], owners, {
      perOwner: 3,
      total: null,
      refinePerOwner: 2,
    });
    assert.deepEqual(q.owners, [
      { login: "alice", used: 0, limit: 3, refine: { used: 1, limit: 2 } },
      { login: "Bob", used: 2, limit: 3, refine: { used: 0, limit: 2 } },
      { login: null, used: 1, limit: 3, refine: { used: 0, limit: 2 } },
    ]);
  });

  it("文面の先頭に、作業中・人ごとの枠・待ち（最長の時間）の行が出る", () => {
    const q = queueStats(states, owners, { perOwner: 3, total: 10 });
    const d = digest([], [], [], q);
    const lines = digestText(d, new Map(), REPO, T).split("\n");
    assert.equal(
      lines[0],
      "作業中 3 本（枠 alice 1/3・Bob 2/3・全体 3/10）・待ち 2 本（最長 1 時間）",
    );
    assert.equal(lines.length, 1);
  });

  it("待ちが 0 件なら最長の時間を出さない。作業中も待ちも 0 件なら行を出さない", () => {
    const busy = queueStats(states.slice(0, 3), owners, { perOwner: 3, total: null });
    assert.equal(queueLine(busy, T), "作業中 3 本（枠 alice 1/3・Bob 2/3）・待ち 0 本");
    assert.equal(longestWait(busy, T), null);
    const idle = queueStats([], owners, { perOwner: 3, total: null });
    assert.equal(queueLine(idle, T), null);
    const d = digest(entries, metas, [], idle);
    assert.equal(digestText(d, new Map(), REPO, T).split("\n")[0], "人の番の Issue（1 件）");
  });

  it("人の番・Approve 待ちの前に、待ちの列の行と空の行を置く", () => {
    const q = queueStats(states, owners, { perOwner: 3, total: null });
    const lines = digestText(digest(entries, metas, [], q), new Map(), REPO, T).split("\n");
    assert.ok(lines[0].startsWith("作業中 3 本"));
    assert.equal(lines[1], "");
    assert.equal(lines[2], "人の番の Issue（1 件）");
  });

  it("人の番・Approve 待ちが 0 件でも、待ちの列があれば送る。3 つとも 0 件・作業中だけなら送らない", () => {
    const waitingOnly = queueStats(states.slice(6), owners, { perOwner: 3, total: null });
    const workingOnly = queueStats(states.slice(0, 3), owners, { perOwner: 3, total: null });
    const idle = queueStats([], owners, { perOwner: 3, total: null });
    assert.equal(digestWanted(digest([], metas, [], waitingOnly)), true);
    assert.equal(digestWanted(digest([], metas, [], workingOnly)), false);
    assert.equal(digestWanted(digest([], metas, [], idle)), false);
    assert.equal(digestWanted(digest([], metas)), false);
    assert.equal(digestWanted(digest(entries, metas, [], idle)), true);
  });

  it("待ちの列だけのまとめも、キューの中身の形として受ける。形の合わない数字は受けない", () => {
    const waitingOnly = queueStats(states.slice(6), owners, { perOwner: 3, total: null });
    const d = digest([], metas, [], waitingOnly);
    assert.ok(isSlackNotice({ kind: "digest", id: digestId(T), at: T, ...d }));
    const bad: QueueStats = { ...waitingOnly, waiting: -1 };
    assert.ok(!isSlackNotice({ kind: "digest", id: digestId(T), at: T, ...d, queue: bad }));
    const idle = queueStats([], owners, { perOwner: 3, total: null });
    assert.ok(
      !isSlackNotice({ kind: "digest", id: digestId(T), at: T, ...digest([], metas, [], idle) }),
    );
  });
});

describe("キューの中身", () => {
  it("DM とまとめの形を見分ける", () => {
    assert.ok(isSlackNotice({ kind: "dm", id: "x", issue: 1, reason: "help", pr: null }));
    assert.ok(isSlackNotice({ kind: "dm", id: "x", issue: 1, reason: "help", pr: 3 }));
    assert.ok(!isSlackNotice({ kind: "dm", id: "x", issue: 1, reason: "nope", pr: null }));
    assert.ok(!isSlackNotice({ kind: "dm", id: "", issue: 1, reason: "help", pr: null }));
    // 人待ちの再通知。remind は true だけを受ける
    assert.ok(
      isSlackNotice({
        kind: "dm",
        id: "x:remind",
        issue: 1,
        reason: "help",
        pr: null,
        remind: true,
      }),
    );
    assert.ok(
      !isSlackNotice({ kind: "dm", id: "x", issue: 1, reason: "help", pr: null, remind: false }),
    );
    assert.ok(
      !isSlackNotice({ kind: "dm", id: "x", issue: 1, reason: "help", pr: null, remind: "yes" }),
    );
    const d = digest(
      [{ issue: 1, reason: "help", since: T }],
      [{ issue: 1, title: "t", people: ["alice"], open: true }],
    );
    assert.ok(isSlackNotice({ kind: "digest", id: digestId(T), at: T, ...d }));
    assert.ok(!isSlackNotice({ kind: "digest", id: digestId(T), at: T, count: 0, groups: [] }));
  });
});

describe("アカウントの休みの知らせ（Issue #326）", () => {
  it("kind rest の形を見分ける。持ち主は文字列か null・until は数", () => {
    assert.ok(
      isSlackNotice({ kind: "rest", id: "account-rest:alice:1", owner: "alice", until: T }),
    );
    assert.ok(isSlackNotice({ kind: "rest", id: "account-rest::1", owner: null, until: T }));
    assert.ok(!isSlackNotice({ kind: "rest", id: "x", owner: "alice", until: String(T) }));
    assert.ok(!isSlackNotice({ kind: "rest", id: "x", owner: "alice", until: Number.NaN }));
    assert.ok(!isSlackNotice({ kind: "rest", id: "x", owner: "alice" }));
    assert.ok(!isSlackNotice({ kind: "rest", id: "x", owner: "", until: T }));
    assert.ok(!isSlackNotice({ kind: "rest", id: "x", owner: 3, until: T }));
    assert.ok(!isSlackNotice({ kind: "rest", id: "", owner: "alice", until: T }));
  });

  it("文面に、いちばん早く休みが解ける時刻が入る", () => {
    const text = restDmText({ until: T });
    assert.match(text, /休み/u);
    assert.ok(text.includes(new Date(T).toISOString()));
    assert.ok(text.includes(`<!date^${Math.floor(T / 1000)}^`));
  });
});

describe("人待ちの再通知の ID", () => {
  it("入りの id に :remind を付け、外すと入りの id に戻る", () => {
    assert.equal(remindId("abc"), "abc:remind");
    assert.equal(entryIdOf("abc:remind"), "abc");
    assert.equal(entryIdOf("abc"), "abc");
  });
});

describe("Slack の答え", () => {
  it("429 は Retry-After を待つ（読めなければ既定の秒数）", () => {
    assert.deepEqual(classifySlack(429, null, "30", 1, T), { kind: "retry", delaySeconds: 30 });
    assert.deepEqual(classifySlack(429, null, null, 1, T), { kind: "retry", delaySeconds: 60 });
  });

  it("5xx はやり直す。ほかの 4xx はやり直さない", () => {
    assert.equal(classifySlack(503, null, null, 1, T).kind, "retry");
    assert.equal(classifySlack(400, null, null, 1, T).kind, "fatal");
  });

  it("200 でも ok が false なら失敗。一時の失敗の語はやり直す", () => {
    assert.deepEqual(classifySlack(200, { ok: true }, null, 1, T), { kind: "sent" });
    assert.equal(
      classifySlack(200, { ok: false, error: "channel_not_found" }, null, 1, T).kind,
      "fatal",
    );
    assert.deepEqual(classifySlack(200, { ok: false, error: "ratelimited" }, "7", 1, T), {
      kind: "retry",
      delaySeconds: 7,
    });
    assert.equal(
      classifySlack(200, { ok: false, error: "internal_error" }, null, 1, T).kind,
      "retry",
    );
    assert.equal(classifySlack(200, null, null, 1, T).kind, "fatal");
  });

  it("error の語は、形の合うものだけを残す", () => {
    assert.equal(slackError({ ok: false, error: "not_in_channel" }), "not_in_channel");
    assert.equal(slackError({ ok: false, error: "x".repeat(100) }), null);
    assert.equal(slackError({ ok: true }), null);
  });

  it("channel と ts は、ok で、どちらも空でない文字列のときだけ返す", () => {
    const ref = { channel: "D0AAAAAAA", ts: "1700000000.000100" };
    assert.deepEqual(slackMessageRef({ ok: true, ...ref }), ref);
    assert.equal(slackMessageRef({ ok: false, ...ref }), null);
    assert.equal(slackMessageRef({ ok: true, channel: ref.channel }), null);
    assert.equal(slackMessageRef({ ok: true, channel: "", ts: ref.ts }), null);
    assert.equal(slackMessageRef({ ok: true, channel: ref.channel, ts: 1700000000 }), null);
    assert.equal(slackMessageRef(null), null);
  });

  it("受け直しの上限で、やり直す答えもあきらめたとする", () => {
    const retry = { kind: "retry" as const, delaySeconds: 1 };
    assert.equal(noticeResult(retry, SLACK_MAX_ATTEMPTS - 1), "retry");
    assert.equal(noticeResult(retry, SLACK_MAX_ATTEMPTS), "gave-up");
    assert.equal(noticeResult({ kind: "fatal" }, 1), "gave-up");
    assert.equal(noticeResult({ kind: "sent" }, SLACK_MAX_ATTEMPTS), "sent");
  });

  it("受け直しの上限は、wrangler.jsonc の知らせのキューの max_retries と同じ", () => {
    const wrangler = readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8");
    const match = /"queue": "routines-metrics-slack", "max_retries": (\d+)/u.exec(wrangler);
    assert.ok(match);
    assert.equal(Number(match[1]), SLACK_MAX_ATTEMPTS);
  });
});
