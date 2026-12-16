/**
 * 盤面（Issue #172。core/board.ts）: 並び・人ごとの数え・エスケープ・外への読み込みが無いこと。ログイン名はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DONE_ROWS,
  escapeHtml,
  orderBoard,
  renderBoard,
  renderNotPlan,
  totalUsage,
  usageByOwner,
  type BoardRow,
  type BoardSnapshot,
} from "../../src/core/board.ts";

const NOW = Date.UTC(2026, 11, 16, 8, 0, 0);

const row = (issue: number, over: Partial<BoardRow> = {}): BoardRow => ({
  issue,
  phase: null,
  wait: null,
  job: null,
  run: null,
  turn: "ai",
  slot: null,
  owner: null,
  nextAt: null,
  reviewedAt: null,
  ...over,
});

const snapshot = (rows: BoardRow[], over: Partial<BoardSnapshot> = {}): BoardSnapshot => ({
  engine: "plan",
  rows,
  reads: { calls: 0, limit: 1200 },
  limits: { perOwner: 3, refinePerOwner: 3, total: null },
  ...over,
});

describe("並び", () => {
  it("作業中 → 待ち（次に見直す時刻の順）→ 外の番 → 人待ち → 終わり", () => {
    const rows = [
      row(1, { turn: "done", reviewedAt: NOW }),
      row(2, { turn: "human" }),
      row(3, { turn: "outside" }),
      row(4, { turn: "waiting", nextAt: NOW + 3000 }),
      row(5, { turn: "waiting", nextAt: NOW + 1000 }),
      row(6, { turn: "waiting", nextAt: null }),
      row(7, { turn: "ai" }),
    ];
    assert.deepEqual(
      orderBoard(rows).map((r) => r.issue),
      [7, 5, 4, 6, 3, 2, 1],
    );
  });

  it("終わりは、最後に見直した時刻の新しい順に直近の 20 件だけ", () => {
    const done = Array.from({ length: DONE_ROWS + 5 }, (_, i) =>
      row(100 + i, { turn: "done", reviewedAt: NOW + i }),
    );
    const ordered = orderBoard([row(1, { turn: "human" }), ...done]);
    assert.equal(DONE_ROWS, 20);
    assert.equal(ordered.length, 1 + 20);
    assert.equal(ordered[1]?.issue, 124);
    assert.equal(ordered.at(-1)?.issue, 105);
  });
});

describe("人ごとの作業中の本数", () => {
  it("作業中と枠を使う外の番を、人ごと・枠の種類ごとに数える（大文字と小文字は区別しない。待ち・人待ち・終わりは数えない）", () => {
    const rows = [
      row(1, { turn: "ai", slot: "implement", owner: "dev-a" }),
      row(2, { turn: "outside", slot: "implement", owner: "Dev-A" }),
      row(3, { turn: "ai", slot: "refine", owner: "dev-a" }),
      row(4, { turn: "waiting", slot: "implement", owner: "dev-a" }),
      row(5, { turn: "outside", slot: null, owner: "dev-a" }),
      row(6, { turn: "ai", slot: "implement", owner: "dev-b" }),
      row(7, { turn: "human", owner: "dev-b" }),
      row(8, { turn: "ai", slot: "implement", owner: null }),
    ];
    assert.deepEqual(usageByOwner(rows), [
      { owner: "dev-a", implement: 2, refine: 1 },
      { owner: "dev-b", implement: 1, refine: 0 },
      { owner: "", implement: 1, refine: 0 },
    ]);
    assert.equal(totalUsage(rows), 5);
  });

  it("枠の上限と、全体の上限（あるときだけ）を出す", () => {
    const rows = [row(1, { slot: "implement", owner: "dev-a" })];
    const html = renderBoard(
      snapshot(rows, { limits: { perOwner: 2, refinePerOwner: 1, total: 5 } }),
      NOW,
    );
    assert.match(html, /<td>dev-a<\/td><td>1 \/ 2<\/td><td>0 \/ 1<\/td>/);
    assert.match(html, /全体: 1 \/ 5/);
    assert.doesNotMatch(renderBoard(snapshot(rows), NOW), /全体:/);
  });
});

describe("HTML", () => {
  it("文字をエスケープする", () => {
    assert.equal(
      escapeHtml(`<a href="x">'&'</a>`),
      "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;",
    );
  });

  it("山かっこや引用符を含むログイン名・理由が、そのまま出ない", () => {
    const evil = `<script>alert("x")</script>`;
    const html = renderBoard(
      snapshot([
        row(1, { turn: "human", phase: "human-wait", wait: `'><img src=x>`, owner: evil }),
        row(2, { turn: "ai", slot: "implement", owner: evil, phase: `<b>"p"</b>` }),
      ]),
      NOW,
    );
    assert.ok(!html.includes(evil));
    assert.ok(!html.includes("<img"));
    assert.ok(!html.includes("<b>"));
    assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"));
    assert.ok(html.includes("&#39;&gt;&lt;img src=x&gt;"));
  });

  it("Issue の番号・状態・仕事・回・持ち主・時刻・読みの回数を出す", () => {
    const html = renderBoard(
      snapshot(
        [
          row(172, {
            turn: "ai",
            phase: "implementing",
            job: "implement",
            run: 3,
            slot: "implement",
            owner: "dev-a",
            nextAt: NOW + 60_000,
            reviewedAt: NOW,
          }),
          row(173, { turn: "human", phase: "human-wait", wait: "question" }),
        ],
        { reads: { calls: 42, limit: 1200 } },
      ),
      NOW,
    );
    assert.match(
      html,
      /<tr class="ai"><td>172<\/td><td>実装中<\/td><td>implement<\/td><td>3<\/td><td>dev-a<\/td><td>2026-12-16T08:01:00.000Z<\/td><td>2026-12-16T08:00:00.000Z<\/td><\/tr>/,
    );
    assert.match(html, /<td>人待ち（question）<\/td>/);
    assert.match(html, /この 1 時間: 42 \/ 1200/);
  });

  it("外への読み込みが無く、30 秒ごとに読み直す", () => {
    for (const html of [
      renderBoard(snapshot([row(1, { owner: "dev-a", slot: "implement" })]), NOW),
      renderNotPlan("rules", NOW),
    ]) {
      assert.doesNotMatch(html, /<script|<link|<img|<iframe|<object|<embed/i);
      assert.doesNotMatch(html, /@import|url\(/i);
      assert.match(html, /<meta http-equiv="refresh" content="30">/);
    }
  });

  it("plan でないときは、決め方の名前と、plan のときだけ表が出る旨を出す（表は無い）", () => {
    const html = renderNotPlan("rules", NOW);
    assert.match(html, /<code>rules<\/code>/);
    assert.match(html, /<code>plan<\/code> のときだけ出ます/);
    assert.doesNotMatch(html, /<table/);
  });
});
