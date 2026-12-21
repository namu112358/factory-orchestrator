/**
 * 監視のダッシュボードの材料の JSON と、出すものの守り。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  assertSafe,
  buildBoard,
  buildDashboard,
  buildHourly,
  buildLead,
  buildSummary,
  buildWaits,
  d1Names,
  d1NamesOfList,
  databaseIn,
  issuesNeedingTitles,
  parseArgs,
  parseSince,
  renderQuery,
  rowsOfWranglerJson,
  type Rows,
  toCostRow,
  toFireRow,
  toReviewRow,
} from "../../scripts/dashboard.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T = Date.UTC(2031, 0, 6, 9, 0); // 09:00 UTC
const REPO = "test-owner/test-repo";
const W = { repository: REPO, since: T - 2 * HOUR, now: T + 30 * MIN };

const review = (issue: number, at: number, phase: string | null, wait: string | null = null) => ({
  issue,
  at,
  cause: "reconcile",
  phase,
  wait,
  api_calls: 2,
});

const rows: Rows = {
  reviews: [
    // 入れ違いの順で渡しても、時刻の順に並べる
    review(7, T - 60 * MIN, "implementing"),
    review(7, T - 90 * MIN, "refine-wait"),
    review(7, T - 10 * MIN, "review-wait"),
    review(9, T - 30 * MIN, "human-wait", "approval"),
    review(12, T - 5 * MIN, "implementing"),
  ],
  reads: [
    { at: T - 90 * MIN, api_calls: 3 },
    { at: T - 60 * MIN, api_calls: 2 },
    { at: T - 1, api_calls: 4 },
    { at: T, api_calls: 5 },
  ],
  fires: [
    { issue: 7, job: "refine", result: "fired", http_status: 200, called_at: T - 89 * MIN },
    {
      issue: 7,
      job: "implement",
      result: "rate-limited",
      http_status: 429,
      called_at: T - 59 * MIN,
    },
    { issue: 7, job: "implement", result: "fired", http_status: 200, called_at: T + 1 * MIN },
  ],
  costs: [
    { issue: 7, at: T - 50 * MIN, cost_usd: 0.1 },
    { issue: 7, at: T - 40 * MIN, cost_usd: 0.2 },
    { issue: 30, at: T - 40 * MIN, cost_usd: 1.5 },
    { issue: null, at: T - 40 * MIN, cost_usd: 0.05 },
  ],
};

const titles = new Map<number, string | null>([
  [7, "題 7"],
  [9, null],
]);

describe("board", () => {
  it("Issue ごとに最後の見直しの phase・wait・時刻と題", () => {
    const b = buildBoard(rows, titles, W);
    assert.deepEqual(b.issues, [
      {
        issue: 7,
        title: "題 7",
        phase: "review-wait",
        wait: null,
        at: new Date(T - 10 * MIN).toISOString(),
      },
      {
        issue: 9,
        title: null,
        phase: "human-wait",
        wait: "approval",
        at: new Date(T - 30 * MIN).toISOString(),
      },
      {
        issue: 12,
        title: null,
        phase: "implementing",
        wait: null,
        at: new Date(T - 5 * MIN).toISOString(),
      },
    ]);
    assert.equal(b.repository, REPO);
    assert.equal(b.since, "2031-01-06T07:00:00.000Z");
    assert.equal(b.until, "2031-01-06T09:30:00.000Z");
  });
});

describe("lead", () => {
  it("隣の行との差を前の行の phase に足し、最後の行は now まで", () => {
    const l = buildLead(rows, titles, W);
    assert.deepEqual(l.issues[0], {
      issue: 7,
      title: "題 7",
      phases: { "refine-wait": 30 * MIN, implementing: 50 * MIN, "review-wait": 40 * MIN },
      total_ms: 120 * MIN,
    });
    assert.deepEqual(l.issues[1]!.phases, { "human-wait": 60 * MIN });
  });

  it("同じ phase に戻ったら足し合わせ、now が前なら 0", () => {
    const l = buildLead(
      {
        ...rows,
        reviews: [
          review(1, T, "a"),
          review(1, T + MIN, "b"),
          review(1, T + 3 * MIN, "a"),
          review(1, T + 10 * MIN, null),
        ],
      },
      new Map(),
      { ...W, now: T + 5 * MIN },
    );
    assert.deepEqual(l.issues[0]!.phases, { a: MIN + 7 * MIN, b: 2 * MIN, "(unknown)": 0 });
  });
});

describe("hourly", () => {
  it("UTC の 1 時間で区切り、間を空けずに並べる", () => {
    const h = buildHourly(rows, W);
    assert.deepEqual(
      h.hours.map((x) => x.hour),
      ["2031-01-06T07:00:00.000Z", "2031-01-06T08:00:00.000Z", "2031-01-06T09:00:00.000Z"],
    );
    // 07:30 の読み 3・07:31 の起動
    assert.equal(h.hours[0]!.api_calls, 3);
    assert.deepEqual(h.hours[0]!.fires, {
      fired: 1,
      "rate-limited": 0,
      error: 0,
      fatal: 0,
      "dropped-shadow": 0,
      "(unknown)": 0,
    });
    // 08:00 の読み 2 と 08:59:59.999 の読み 4 は 08 時台。09:00 ちょうどは 09 時台
    assert.equal(h.hours[1]!.api_calls, 6);
    assert.equal(h.hours[1]!.fires["rate-limited"], 1);
    assert.equal(h.hours[2]!.api_calls, 5);
    assert.equal(h.hours[2]!.fires_total, 1);
  });

  it("行が無ければ空", () => {
    assert.deepEqual(buildHourly({ reviews: [], reads: [], fires: [], costs: [] }, W).hours, []);
  });

  it("結果の分からない起動（result が NULL）は (unknown) に数える", () => {
    const h = buildHourly(
      {
        ...rows,
        fires: [
          ...rows.fires,
          { issue: 9, job: "fix", result: null, http_status: null, called_at: T + 2 * MIN },
        ],
      },
      W,
    );
    assert.equal(h.hours[2]!.fires["(unknown)"], 1);
    assert.equal(h.hours[2]!.fires_total, 2);
  });

  it("期間の始まりより前の時間帯は出さない", () => {
    const h = buildHourly(rows, { ...W, since: T - 30 * MIN });
    assert.equal(h.hours[0]!.hour, "2031-01-06T08:00:00.000Z");
  });
});

describe("waits", () => {
  it("最後の phase が -wait の Issue を phase ごとに、wait が NULL でない Issue を wait ごとに数える", () => {
    const w = buildWaits(
      {
        ...rows,
        reviews: [
          ...rows.reviews,
          review(13, T, "review-wait"),
          review(14, T, "implementing", "question"),
        ],
      },
      W,
    );
    assert.deepEqual(w.phase_waits, { "review-wait": 2, "human-wait": 1 });
    assert.deepEqual(w.human_waits, { approval: 1, question: 1 });
    assert.equal(w.phase_waits_total, 3);
    assert.equal(w.human_waits_total, 2);
  });
});

describe("summary", () => {
  it("Issue の数・起動の数・読みの合計・費用の合計と Issue ごとの費用", () => {
    const s = buildSummary(rows, W);
    assert.equal(s.issues, 4); // 7・9・12・30
    assert.equal(s.fires, 3);
    assert.deepEqual(s.fires_by_result, {
      fired: 2,
      "rate-limited": 1,
      error: 0,
      fatal: 0,
      "dropped-shadow": 0,
      "(unknown)": 0,
    });
    assert.equal(s.api_calls, 14);
    // 結果の分からない起動も起動として数える
    const withUnknown = buildSummary(
      {
        ...rows,
        fires: [
          ...rows.fires,
          { issue: 9, job: "fix", result: null, http_status: null, called_at: T },
        ],
      },
      W,
    );
    assert.equal(withUnknown.fires, 4);
    assert.equal(withUnknown.fires_by_result["(unknown)"], 1);
    assert.equal(s.cost_usd, 1.85);
    assert.deepEqual(s.cost_by_issue, [
      { issue: 7, cost_usd: 0.3 },
      { issue: 30, cost_usd: 1.5 },
      { issue: null, cost_usd: 0.05 },
    ]);
  });

  it("行が無くても形はそろう", () => {
    const d = buildDashboard({ reviews: [], reads: [], fires: [], costs: [] }, new Map(), W);
    assert.deepEqual(Object.keys(d), ["board", "lead", "hourly", "waits", "summary"]);
    assert.equal(d.summary.issues, 0);
    assert.equal(d.summary.cost_usd, 0);
    assert.deepEqual(d.board.issues, []);
    assert.deepEqual(d.waits.phase_waits, {});
  });

  it("題を読む先は見直しに出た Issue", () => {
    assert.deepEqual(issuesNeedingTitles(rows), [7, 9, 12]);
  });
});

describe("出すものの守り", () => {
  it("作った JSON はそのまま通る（リポジトリの名前は許す）", () => {
    const d = buildDashboard(rows, titles, W);
    for (const v of Object.values(d)) {
      assert.doesNotThrow(() => assertSafe(v, ["test-owner", "someone"], [REPO]));
    }
  });

  for (const key of ["session_id", "ccr_session_id", "owner", "login", "host", "Session_Id"]) {
    it(`禁止のキー ${key} を断る`, () => {
      assert.throws(() => assertSafe({ issues: [{ issue: 1, [key]: "x" }] }, []), /出さないキー/u);
    });
  }

  it("ログイン名の値を断る（大文字小文字を問わない・文の中でも）", () => {
    assert.throws(() => assertSafe({ title: "Someone の確認" }, ["someone"]), /ログイン名/u);
    assert.throws(() => assertSafe([{ a: ["x", "SOMEONE"] }], ["someone"]), /ログイン名/u);
    assert.throws(() => assertSafe({ waits: { someone: 1 } }, ["someone"]), /ログイン名/u);
  });

  it("ログイン名を含む別の語は断らない", () => {
    assert.doesNotThrow(() => assertSafe({ title: "someones-thing の話" }, ["someone"]));
  });

  it("許した値と違う、リポジトリの持ち主を含む文は断る", () => {
    assert.throws(
      () => assertSafe({ title: "test-owner/other" }, ["test-owner"], [REPO]),
      /ログイン名/u,
    );
  });
});

describe("引数", () => {
  const NOW = T;
  it("既定は直近 24 時間・--remote・routines-metrics", () => {
    assert.deepEqual(parseArgs(["--repository", "owner/name", "--out", "out"], NOW), {
      repository: "owner/name",
      out: "out",
      since: NOW - 24 * HOUR,
      mode: "remote",
      database: "routines-metrics",
      denyLogins: [],
    });
  });

  it("--since・--local・--database・--deny-logins", () => {
    const o = parseArgs(
      [
        "--repository",
        "o.w-n_er/na.me",
        "--out",
        "d",
        "--since",
        "2031-01-01T00:00:00Z",
        "--local",
        "--database",
        "db-2",
        "--deny-logins",
        "a, b,,c",
      ],
      NOW,
    );
    assert.equal(o.since, Date.UTC(2031, 0, 1));
    assert.equal(o.mode, "local");
    assert.equal(o.database, "db-2");
    assert.deepEqual(o.denyLogins, ["a", "b", "c"]);
    assert.equal(parseSince("1700000000000"), 1700000000000);
  });

  it("--remote と --local は後に書いたほうを使う", () => {
    const base = ["--repository", "a/b", "--out", "o"];
    assert.equal(parseArgs([...base, "--remote", "--local"], NOW).mode, "local");
    assert.equal(parseArgs([...base, "--local", "--remote"], NOW).mode, "remote");
  });

  for (const bad of [
    "owner/name'",
    "owner/na me",
    "owner",
    "owner/name/x",
    "",
    "o'; DROP TABLE x;--/n",
    " owner/name",
    "-x/name",
    "--persist-to/name",
  ]) {
    it(`--repository の形が合わない値 ${JSON.stringify(bad)} を断る`, () => {
      assert.throws(() => parseArgs([`--repository=${bad}`, "--out", "o"], NOW), /リポジトリ/u);
    });
  }

  it("--repository・--out が無い・知らない引数・読めない --since を断る", () => {
    assert.throws(() => parseArgs(["--out", "o"], NOW), /--repository が要る/u);
    assert.throws(() => parseArgs(["--repository", "a/b"], NOW), /--out が要る/u);
    assert.throws(
      () => parseArgs(["--repository", "a/b", "--out", "o", "--x"], NOW),
      /知らない引数/u,
    );
    assert.throws(
      () => parseArgs(["--repository", "a/b", "--out", "o", "--since", "昨日"], NOW),
      /--since/u,
    );
  });
});

describe("D1 の名前", () => {
  it("wrangler の設定の d1_databases から名前を読み、頭が - などの形の合わない名前は除く", () => {
    const config = {
      d1_databases: [
        { binding: "DB", database_name: "routines-metrics" },
        { binding: "B", database_name: "db_2" },
        { binding: "C", database_name: "-x" },
        { binding: "D", database_name: "a b" },
        { binding: "E" },
      ],
    };
    assert.deepEqual(d1Names(config), ["routines-metrics", "db_2"]);
    for (const config of [null, {}, { d1_databases: "x" }]) assert.deepEqual(d1Names(config), []);
  });

  it("wrangler d1 list --json の出力からアカウントの D1 の名前を読み、形の合わない名前は除く", () => {
    const stdout = `▲ [WARNING] 前置き\n${JSON.stringify([
      { uuid: "u1", name: "factory-records" },
      { uuid: "u2", name: "routines-metrics" },
      { uuid: "u3", name: "-x" },
      { uuid: "u4" },
    ])}`;
    assert.deepEqual(d1NamesOfList(stdout), ["factory-records", "routines-metrics"]);
    assert.deepEqual(d1NamesOfList("[]"), []);
    assert.throws(() => d1NamesOfList("ログイン"), /JSON が無い/u);
  });

  it("--database は流す先にある名前だけを受け、一覧の側の文字を返す", () => {
    const names = ["factory-records", "routines-metrics"];
    assert.equal(databaseIn(names, "factory-records"), "factory-records");
    for (const wanted of ["--persist-to", "-x", "a b", "other", "Factory-records"])
      assert.throws(() => databaseIn(names, wanted), /--database は、流す先にある D1/u, wanted);
    assert.throws(() => databaseIn([], "routines-metrics"), /（ある D1: 無い）/u);
  });
});

describe("問い合わせ", () => {
  const files = [
    "dashboard-reviews.sql",
    "dashboard-reads.sql",
    "dashboard-fires.sql",
    "dashboard-costs.sql",
  ];
  const sqlOf = (f: string): string =>
    readFileSync(new URL(`../../queries/${f}`, import.meta.url), "utf8");
  const statement = (sql: string): string =>
    sql
      .split("\n")
      .filter((l) => !l.startsWith("--"))
      .join("\n");

  for (const f of files) {
    it(`${f} は人に結びつく列を選ばず、repository と期間の始まりで絞る`, () => {
      const s = statement(sqlOf(f));
      const select = new Set(s.slice(s.indexOf("SELECT"), s.indexOf("FROM")));
      for (const col of ["session_id", "ccr_session_id", "owner", "attributes", "*"]) {
        assert.ok(!select.has(col), `${f} が ${col} を選ぶ`);
      }
      assert.match(s, /WHERE repository='__REPOSITORY__'/u);
      assert.match(s, />=__SINCE__/u);
    });

    it(`${f} の仮の文字を置き換える`, () => {
      const out = renderQuery(sqlOf(f), "owner/name", 1700000000000);
      assert.ok(out.includes("repository='owner/name'"));
      assert.ok(out.includes(">=1700000000000"));
      assert.ok(!out.includes("__"));
    });
  }

  it("置き換えで形の合わないリポジトリと期間を断る", () => {
    for (const repository of ["a/b'", "-a/b"])
      assert.throws(() => renderQuery("x", repository, 0), /リポジトリ/u, repository);
    for (const since of [-1, 1.5, Number.MAX_SAFE_INTEGER + 2, Number.NaN])
      assert.throws(() => renderQuery("x", "a/b", since), /期間/u, String(since));
    assert.throws(() => renderQuery("__OTHER__", "a/b", 0), /仮の文字/u);
  });
});

describe("wrangler の出力と行", () => {
  it("文ごとの results をつなぐ", () => {
    const out = JSON.stringify([
      { results: [{ at: 1, api_calls: 2 }], success: true },
      { results: [], success: true },
    ]);
    assert.deepEqual(rowsOfWranglerJson(out), [{ at: 1, api_calls: 2 }]);
    assert.throws(() => rowsOfWranglerJson("error"), /JSON/u);
    assert.throws(() => rowsOfWranglerJson("[{}]"), /results/u);
  });

  it("行の型を確かめる", () => {
    assert.deepEqual(
      toReviewRow({ issue: 1, at: 2, cause: "c", phase: null, wait: null, api_calls: 0 }),
      {
        issue: 1,
        at: 2,
        cause: "c",
        phase: null,
        wait: null,
        api_calls: 0,
      },
    );
    assert.equal(toCostRow({ issue: null, at: 1, cost_usd: 0.5 }).issue, null);
    assert.equal(
      toFireRow({ issue: 1, job: "x", result: null, http_status: null, called_at: 1 }).result,
      null,
    );
    assert.throws(
      () => toFireRow({ issue: "1", job: "x", result: "fired", http_status: null, called_at: 1 }),
      /issue/u,
    );
  });
});
