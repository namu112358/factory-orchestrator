/**
 * 使用量の上限で休んだアカウントの見分けと、休みのアカウントの口を飛ばす選び方（core/account-rest.ts・core/ports.ts）。
 * URL・トークン・ログイン名・アカウントの名前はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  allAccountsResting,
  allRestingUntil,
  DEFAULT_ACCOUNT_REST_MINUTES,
  judgeAccountRest,
  parseAccountRest,
  restNoticeId,
  type AccountRun,
} from "../../src/dispatch/core/account-rest.ts";
import {
  candidatePorts,
  ownerAccounts,
  parsePortBook,
  pickPort,
  portAccount,
  restingPorts,
} from "../../src/dispatch/core/ports.ts";

const URL_1 = "https://fire-1.invalid/v1/claude_code/routines/trig_1/fire";
const URL_2 = "https://fire-2.invalid/v1/claude_code/routines/trig_2/fire";
const URL_3 = "https://fire-3.invalid/v1/claude_code/routines/trig_3/fire";
const URL_4 = "https://fire-4.invalid/v1/claude_code/routines/trig_4/fire";

const MIN = 60_000;
const T = Date.UTC(2026, 11, 16, 12, 0, 0);
const REST = 60 * MIN;

const unclaimed = (firedAt: number): AccountRun => ({ firedAt, result: "unclaimed" });
const claimed = (firedAt: number): AccountRun => ({ firedAt, result: "claimed" });
const pending = (firedAt: number): AccountRun => ({ firedAt, result: "pending" });

describe("parseAccountRest（ACCOUNT_REST_MINUTES）", () => {
  it("無い・空なら既定の 60 分", () => {
    assert.equal(DEFAULT_ACCOUNT_REST_MINUTES, 60);
    assert.deepEqual(parseAccountRest(undefined), { restMs: 60 * MIN, problems: [] });
    assert.deepEqual(parseAccountRest(" "), { restMs: 60 * MIN, problems: [] });
  });

  it("1 から 1440 の整数（分）を読む", () => {
    assert.deepEqual(parseAccountRest("90"), { restMs: 90 * MIN, problems: [] });
    assert.deepEqual(parseAccountRest("1440"), { restMs: 1440 * MIN, problems: [] });
  });

  it("形の合わない値は既定にし、problems に残す", () => {
    for (const raw of ["0", "-5", "1.5", "abc", "1441", "05"]) {
      assert.deepEqual(parseAccountRest(raw), {
        restMs: 60 * MIN,
        problems: ["ACCOUNT_REST_MINUTES が合いません"],
      });
    }
  });
});

describe("judgeAccountRest（取る知らせの来ない期限切れで休みを見分ける）", () => {
  const judge = (runs: AccountRun[], rest: { until: number } | null = null, now = T) =>
    judgeAccountRest({ runs, rest, restMs: REST, now });

  it("取る知らせの来ない期限切れが 1 回なら休みにしない", () => {
    assert.deepEqual(judge([unclaimed(T - 20 * MIN)]), { kind: "keep" });
    assert.deepEqual(judge([claimed(T - 60 * MIN), unclaimed(T - 20 * MIN)]), { kind: "keep" });
  });

  it("同じアカウントで 2 回続いたら、今から休みの長さだけ休みにする", () => {
    assert.deepEqual(judge([unclaimed(T - 40 * MIN), unclaimed(T - 20 * MIN)]), {
      kind: "rest",
      until: T + REST,
    });
  });

  it("間に取れた回があれば数え直す（休みにしない）", () => {
    assert.deepEqual(
      judge([unclaimed(T - 60 * MIN), claimed(T - 40 * MIN), unclaimed(T - 20 * MIN)]),
      { kind: "keep" },
    );
  });

  it("まだ分からない回は数えない。並びの順は問わない（起動した時刻の順に見る）", () => {
    assert.deepEqual(
      judge([unclaimed(T - 20 * MIN), pending(T - 30 * MIN), unclaimed(T - 40 * MIN)]),
      { kind: "rest", until: T + REST },
    );
    assert.deepEqual(judge([]), { kind: "keep" });
    assert.deepEqual(judge([pending(T)]), { kind: "keep" });
  });

  it("休みの終わりを過ぎて試した回で取る知らせが来たら、休みを解く", () => {
    const rest = { until: T - 30 * MIN };
    assert.deepEqual(
      judge([unclaimed(T - 120 * MIN), unclaimed(T - 100 * MIN), claimed(T - 20 * MIN)], rest),
      { kind: "lift" },
    );
  });

  it("試した回が取る知らせの来ない期限切れなら、2 回を待たずに 1 回でまた休む", () => {
    const rest = { until: T - 30 * MIN };
    assert.deepEqual(
      judge([unclaimed(T - 120 * MIN), unclaimed(T - 100 * MIN), unclaimed(T - 20 * MIN)], rest),
      { kind: "rest", until: T + REST },
    );
  });

  it("休みの終わりちょうどに試した回が、同じ時刻に期限切れと分かっても、また休む", () => {
    assert.deepEqual(judge([unclaimed(T)], { until: T }), { kind: "rest", until: T + REST });
  });

  it("休みの中に、休みの前に起動した回が期限切れになっても、休みを延ばさない", () => {
    const rest = { until: T + 30 * MIN };
    assert.deepEqual(
      judge([unclaimed(T - 50 * MIN), unclaimed(T - 40 * MIN), unclaimed(T - 30 * MIN)], rest),
      { kind: "keep" },
    );
  });
});

/** dev-a が 2 つのアカウント（a1 に 2 つ・a2 に 2 つ）の口を持つ。dev-b は account を書かない */
const vars = {
  people: [
    [
      "DEV_A",
      JSON.stringify([
        { url: URL_1, token: "t1", account: "a1" },
        { url: URL_2, token: "t2", account: "a1" },
        { url: URL_3, token: "t3", account: "a2" },
        { url: URL_4, token: "t4", account: "a2" },
      ]),
    ],
    ["DEV_B", JSON.stringify([{ url: URL_1, token: "t1" }])],
  ] as [string, string][],
  perOwner: "4",
};

describe("口の account（Issue #306・#308）", () => {
  it("口ごとの account を読み、口の名前からアカウントを引く。書いていない口は null", () => {
    const { book, problems } = parsePortBook(vars);
    assert.deepEqual(problems, []);
    assert.deepEqual(portAccount("login:dev-a", book), { owner: "dev-a", account: "a1" });
    assert.deepEqual(portAccount("login:dev-a#3", book), { owner: "dev-a", account: "a2" });
    assert.equal(portAccount("login:dev-b", book), null);
    assert.equal(portAccount("login:dev-c", book), null);
  });

  it("形の合わない account は名前無しにし、problems に残す（名前・URL・トークンは出さない）", () => {
    const { book, problems } = parsePortBook({
      people: [
        [
          "DEV_A",
          JSON.stringify([
            { url: URL_1, token: "t1", account: "名前" },
            { url: URL_2, token: "t2", account: 3 },
            { url: URL_3, token: "t3", account: "ok-1" },
          ]),
        ],
      ],
    });
    assert.equal(problems.length, 2);
    for (const p of problems) {
      assert.match(p, /Claude のアカウントの形が合いません/u);
      assert.doesNotMatch(p, /名前"|invalid|t1|t2|dev-a/u);
    }
    assert.equal(portAccount("login:dev-a", book), null);
    assert.equal(portAccount("login:dev-a#2", book), null);
    assert.deepEqual(portAccount("login:dev-a#3", book), { owner: "dev-a", account: "ok-1" });
    // 口そのものは使える
    assert.deepEqual(candidatePorts("dev-a", "implement", book), [
      "login:dev-a",
      "login:dev-a#2",
      "login:dev-a#3",
    ]);
  });
});

describe("休みのアカウントの口を飛ばす（restingPorts・pickPort）", () => {
  const { book } = parsePortBook(vars);
  const ports = candidatePorts("dev-a", "implement", book);

  it("1 つめのアカウントが休みなら、2 つめのアカウントの口を選ぶ", () => {
    const resting = restingPorts(
      ports,
      book,
      [{ owner: "dev-a", account: "a1", until: T + REST }],
      T,
    );
    assert.deepEqual(
      [...resting],
      [
        ["login:dev-a", T + REST],
        ["login:dev-a#2", T + REST],
      ],
    );
    assert.deepEqual(pickPort(ports, new Set(), new Map(), resting), {
      kind: "go",
      port: "login:dev-a#3",
    });
  });

  it("休みの終わりを過ぎたら、1 つめのアカウントの口を選ぶ", () => {
    const rests = [{ owner: "dev-a", account: "a1", until: T + REST }];
    const resting = restingPorts(ports, book, rests, T + REST);
    assert.equal(resting.size, 0);
    assert.deepEqual(pickPort(ports, new Set(), new Map(), resting), {
      kind: "go",
      port: "login:dev-a",
    });
  });

  it("どのアカウントも休みなら起動せず、いちばん早く解ける時刻まで待つ", () => {
    const rests = [
      { owner: "dev-a", account: "a1", until: T + 50 * MIN },
      { owner: "dev-a", account: "a2", until: T + 30 * MIN },
    ];
    const resting = restingPorts(ports, book, rests, T);
    assert.deepEqual(pickPort(ports, new Set(), new Map(), resting), {
      kind: "wait",
      until: T + 30 * MIN,
    });
    assert.equal(allRestingUntil(ports, resting), T + 30 * MIN);
    // 1 つでも休みでない口があれば待たせない
    const one = restingPorts(ports, book, rests.slice(0, 1), T);
    assert.equal(allRestingUntil(ports, one), null);
    assert.equal(allRestingUntil([], one), null);
  });

  it("上限（429）の待ちと休みが重なった口は、遅い方まで待つ", () => {
    const resting = new Map([["login:dev-a", T + 10 * MIN]]);
    const limited = new Map([["login:dev-a", T + 20 * MIN]]);
    assert.deepEqual(pickPort(["login:dev-a"], new Set(), limited, resting), {
      kind: "wait",
      until: T + 20 * MIN,
    });
  });

  it("休みの終わりが上限（429）の待ちより遅い口は、休みの終わりまで待つ", () => {
    const resting = new Map([["login:dev-a", T + 20 * MIN]]);
    const limited = new Map([["login:dev-a", T + 10 * MIN]]);
    assert.deepEqual(pickPort(["login:dev-a"], new Set(), limited, resting), {
      kind: "wait",
      until: T + 20 * MIN,
    });
  });

  it("ほかの人の同じ名前のアカウントの休みでは飛ばさない", () => {
    const resting = restingPorts(
      ports,
      book,
      [{ owner: "dev-b", account: "a1", until: T + REST }],
      T,
    );
    assert.equal(resting.size, 0);
  });

  it("account を書かない（アカウント 1 つの）人は、休みがあっても今と同じ口を選ぶ", () => {
    const b = candidatePorts("dev-b", "implement", book);
    const resting = restingPorts(b, book, [{ owner: "dev-b", account: "a1", until: T + REST }], T);
    assert.equal(resting.size, 0);
    assert.deepEqual(pickPort(b, new Set(), new Map(), resting), {
      kind: "go",
      port: "login:dev-b",
    });
    assert.deepEqual(pickPort(b, new Set(), new Map()), { kind: "go", port: "login:dev-b" });
  });
});

describe("全部休みの判定（allAccountsResting・ownerAccounts・restNoticeId。Issue #326）", () => {
  const { book } = parsePortBook(vars);

  it("持ち主の口の帳面のアカウントを集める。account を書いていない口は null・登録の無い人は空", () => {
    assert.deepEqual(ownerAccounts("dev-a", book), ["a1", "a1", "a2", "a2"]);
    assert.deepEqual(ownerAccounts("dev-b", book), [null]);
    assert.deepEqual(ownerAccounts("dev-z", book), []);
  });

  it("種類ごとの並びがあれば、その並びの口のアカウントも集める（同じ口は重ねない）", () => {
    const { book: kinds } = parsePortBook({
      people: [
        [
          "DEV_A",
          JSON.stringify({
            refine: [{ url: URL_1, token: "t1", account: "r1" }],
            implement: [{ url: URL_2, token: "t2", account: "i1" }],
          }),
        ],
      ],
      perOwner: "4",
    });
    assert.deepEqual(ownerAccounts("dev-a", kinds), ["r1", "i1"]);
  });

  it("全部のアカウントに休みの行があるとき真、1 つでも行が無いとき偽", () => {
    const accounts = ownerAccounts("dev-a", book);
    assert.equal(allAccountsResting(accounts, new Set(["a1", "a2"])), true);
    assert.equal(allAccountsResting(accounts, new Set(["a1"])), false);
    assert.equal(allAccountsResting(accounts, new Set()), false);
  });

  it("休みの終わりを過ぎていても、行があれば休みとして数える（行の有無だけを見る）", () => {
    // 行の集まりは account_rests の行そのもの（until は見ない）。終わりを過ぎて試している a1 も休みのまま
    const rests = [
      { account: "a1", until: T - MIN },
      { account: "a2", until: T + REST },
    ];
    assert.equal(
      allAccountsResting(ownerAccounts("dev-a", book), new Set(rests.map((r) => r.account))),
      true,
    );
  });

  it("口が無い・account を書いていない口があるなら偽", () => {
    assert.equal(allAccountsResting([], new Set(["a1"])), false);
    assert.equal(allAccountsResting(ownerAccounts("dev-b", book), new Set(["a1"])), false);
    assert.equal(allAccountsResting(["a1", null], new Set(["a1"])), false);
  });

  it("知らせの ID は持ち主と全部休みに入った時刻で決まる（既定の口は持ち主を空にする）", () => {
    assert.equal(restNoticeId("dev-a", T), `account-rest:dev-a:${T}`);
    assert.equal(restNoticeId(null, T), `account-rest::${T}`);
    assert.notEqual(restNoticeId("dev-a", T), restNoticeId("dev-a", T + 1));
  });
});
