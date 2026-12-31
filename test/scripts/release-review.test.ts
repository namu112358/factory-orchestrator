import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  lastTag,
  MARKER,
  pullNumbers,
  reviewComment,
  writeReview,
} from "../../scripts/release-review.ts";
import { approvalOutput, KINDS } from "../../src/flow/core/change-class.ts";
import { APPROVAL_CHECK_NAME } from "../../src/flow/core/rules.ts";

it("pullNumbers は、題の終わりの番号だけを、重ねずに読む", () => {
  assert.deepEqual(
    pullNumbers(["feat: a (#12)\n\nRefs #3", "fix: #5 を直す (#13)", "docs: 番号なし", "b (#12)"]),
    [12, 13],
  );
});

it("lastTag は、release-please の台帳の版に v を付ける", () => {
  assert.match(lastTag(), /^v\d+\.\d+\.\d+$/u);
});

describe("reviewComment", () => {
  const pull = (number: number, line: string) => ({
    number,
    title: `題${number}`,
    body: line,
  });

  it("大きい変更とリスクが高い変更を畳まずに出し、残りは畳んで、どの PR も 1 回ずつ並べる", () => {
    const text = reviewComment(
      [
        pull(1, "区分: 小さい — x"),
        pull(2, "区分: 大きい — 担当者が替わる"),
        pull(3, "区分: 守りを弱める — 上限が増える"),
        pull(4, "区分: 見えないがリスクが高い — 判定が変わる"),
        pull(5, "区分なし"),
        pull(6, "区分: 変わらない — y"),
      ],
      "o/r",
    );
    assert.ok(text.startsWith(MARKER));
    const order = ["| #2 |", "| #3 |", "| #4 |", "<details>", "- #5 題5", "| #1 |", "| #6 |"].map(
      (s) => text.indexOf(s),
    );
    assert.ok(!order.includes(-1));
    assert.deepEqual(
      order,
      order.toSorted((a, b) => a - b),
    );
    assert.equal(text.match(/\[止めるべきだった\]\(/gu)?.length, 6);
  });

  it("どの区分の PR も 1 回だけ出し、「費用が増える」は件数つきの見出しの下に畳まずに出す", () => {
    const pulls = KINDS.map((kind, i) => pull(11 + i, `区分: ${kind} — 理由`));
    const text = reviewComment(pulls, "o/r");
    for (const { number } of pulls)
      assert.equal(text.split(`| #${number} |`).length, 2, `#${number}`);
    const cost = 11 + KINDS.indexOf("費用が増える");
    const under = text.split("\n\n### 費用が増える変更（1 件）\n\n")[1]?.split("\n\n")[0];
    assert.ok(under?.includes(`| #${cost} |`));
    assert.ok(text.indexOf("### リスクが高い変更") < text.indexOf("### 費用が増える変更"));
    assert.ok(text.indexOf(`| #${cost} |`) < text.indexOf("<details>"));
  });

  it("コメントの字数の上限に収まるまで、軽い区分から番号だけにし、どの PR の番号も落とさない", () => {
    const many = (count: number, reason: string) =>
      ["大きい", "小さい", "変わらない"].flatMap((kind, k) =>
        Array.from({ length: count }, (_, i) =>
          pull(1000 * (k + 1) + i, `区分: ${kind} — ${reason}`),
        ),
      );
    for (const pulls of [many(100, "あ".repeat(100)), many(300, "あ".repeat(300))]) {
      const text = reviewComment(pulls, "o/r");
      assert.ok(text.length <= 65_000, `${text.length} 字`);
      for (const { number } of pulls) assert.match(text, new RegExp(`#${number}\\b`, "u"));
    }
    const text = reviewComment(many(100, "あ".repeat(100)), "o/r");
    assert.ok(text.includes("| #1000 |"));
    assert.ok(!text.includes("| #3000 |"));
  });

  it("大きい変更が無ければ、無いと書く", () => {
    assert.match(reviewComment([], "o/r"), /区分が「大きい」の PR はありません/u);
  });

  it("題と理由の書式・HTML・人への知らせを働かせない", () => {
    const text = reviewComment(
      [
        {
          number: 1,
          title: "a | b www.example.com",
          body: "区分: 大きい — @someone &#64;someone <img src=x> [x](https://example.com)",
        },
      ],
      "o/r",
    );
    assert.ok(text.includes(String.raw`a \| b`));
    assert.doesNotMatch(text, /@someone|&#64;|[^\\]<img|[^\\]\[x|https:\/\/example|www\./u);
  });
});

it("「止めるべきだった」は、目的と受入条件のある雛形の、題の入った Issue の下書きを開く", () => {
  const text = reviewComment([{ number: 7, title: "a", body: "" }], "o/r");
  const url = new URL(/\((https:[^)]+)\)/u.exec(text)![1]!);
  assert.equal(url.origin + url.pathname, "https://github.com/o/r/issues/new");
  assert.match(url.searchParams.get("title")!, /^#7 /u);
  const template = new URL(
    `../../.github/ISSUE_TEMPLATE/${url.searchParams.get("template")}`,
    import.meta.url,
  );
  assert.match(readFileSync(template, "utf8"), /^## 目的$[^]*^## 受入条件$/mu);
});

describe("writeReview", () => {
  type Sent = { method: string; path: string; body: string };
  const github = (over: Record<string, unknown>) => {
    const sent: Sent[] = [];
    const answers: Record<string, unknown> = {
      "/pulls?state=open": [
        { number: 8, head: { ref: "release-please--main" }, user: { login: "someone" } },
        {
          number: 9,
          head: { ref: "release-please--main" },
          user: { login: "github-actions[bot]" },
        },
      ],
      "/compare/v1.0.0...main": {
        commits: [{ sha: "0123456789", commit: { message: "feat: a (#2)" } }],
      },
      "/pulls/2": { number: 2, title: "a", body: "区分: 大きい — b", head: { sha: "c2" } },
      "/issues/9/comments": [],
      ...over,
    };
    const fetcher = ((url: string, init: { method: string; body?: string }) => {
      const path = url.replace("https://api.github.com/repos/o/r", "");
      if (init.method !== "GET") sent.push({ method: init.method, path, body: init.body ?? "" });
      const key = Object.keys(answers).find((k) => answers[k] !== undefined && path.startsWith(k));
      if (key === undefined)
        return init.method === "GET"
          ? Promise.resolve(new Response("", { status: 404 }))
          : Promise.resolve(Response.json({}));
      return Promise.resolve(Response.json(answers[key]));
    }) as unknown as typeof fetch;
    return { sent, fetcher };
  };

  it("release-please の版の PR に、コメントを 1 つ書く", async () => {
    const { sent, fetcher } = github({});
    await writeReview("o/r", "v1.0.0", "t", fetcher);
    assert.deepEqual(
      sent.map((s) => [s.method, s.path]),
      [["POST", "/issues/9/comments"]],
    );
    assert.match(sent[0]!.body, /\| #2 \|/u);
  });

  it("本体の Worker のチェックが方針で通した PR だけに、方針の印を付ける", async () => {
    const { summary } = approvalOutput({ reason: undefined, policy: "id-1" });
    const passed = { app: { slug: "factory" }, conclusion: "success", output: { summary } };
    const cases: [object, boolean][] = [
      [passed, true],
      [{ ...passed, app: { slug: "github-actions" } }, false],
      [{ ...passed, conclusion: "neutral", output: { summary: "区分が「守りを弱める」" } }, false],
    ];
    for (const [run, marked] of cases) {
      const body = "区分: 守りを弱める — b\n方針: id-1 の範囲内 — c";
      const { sent, fetcher } = github({
        "/pulls/2": { number: 2, title: "a", body, head: { sha: "c2" } },
        [`/commits/c2/check-runs?check_name=${APPROVAL_CHECK_NAME}`]: { check_runs: [run] },
      });
      await writeReview("o/r", "v1.0.0", "t", fetcher);
      assert.equal(sent[0]!.body.includes("方針 id-1 で、Approve なし"), marked);
    }
  });

  it("自分のコメントがあれば書き直し、ほかの人の同じ印のコメントには触らない", async () => {
    const { sent, fetcher } = github({
      "/issues/9/comments": [
        { id: 70, body: `${MARKER}\n偽`, user: { login: "someone" } },
        { id: 71, body: `${MARKER}\n前`, user: { login: "github-actions[bot]" } },
      ],
    });
    await writeReview("o/r", "v1.0.0", "t", fetcher);
    assert.deepEqual(
      sent.map((s) => [s.method, s.path]),
      [["PATCH", "/issues/comments/71"]],
    );
  });

  it("100 件を超える commit も、次の頁まで読む。PR の番号が無い commit は数だけ出す", async () => {
    const page = (n: number, message: string) => ({
      commits: Array.from({ length: n }, () => ({ sha: "0123456789", commit: { message } })),
    });
    const { sent, fetcher } = github({
      "/compare/v1.0.0...main?per_page=100&page=1": page(100, "docs: 直接の push"),
      "/compare/v1.0.0...main?per_page=100&page=2": page(1, "feat: a (#2)"),
      "/compare/v1.0.0...main": undefined,
    });
    await writeReview("o/r", "v1.0.0", "t", fetcher);
    assert.match(sent[0]!.body, /\| #2 \|/u);
    assert.match(sent[0]!.body, /番号が無い commit が 100 件/u);
    assert.match(sent[0]!.body, /0123456 までの一覧/u);
  });

  it("版の PR が無ければ、何も書かない", async () => {
    const { sent, fetcher } = github({ "/pulls?state=open": [] });
    await writeReview("o/r", "v1.0.0", "t", fetcher);
    assert.deepEqual(sent, []);
  });

  it("リポジトリの名前とタグの値で、送り先の道を変えさせない", async () => {
    const { sent, fetcher } = github({ "/compare/..%2F..%2Fx%3Fy...main": { commits: [] } });
    await writeReview("o/r", "../../x?y", "t", fetcher);
    assert.equal(sent.length, 1);
    for (const name of ["o/r/../x", "../r", "o/.."]) {
      await assert.rejects(writeReview(name, "v1.0.0", "t", fetcher), /owner\/repo の形/u);
    }
  });

  it("読めなければ失敗にする（一部だけの一覧を書かない）", async () => {
    const { sent, fetcher } = github({
      "/compare/v1.0.0...main": {
        commits: [{ sha: "0123456789", commit: { message: "a (#404)" } }],
      },
    });
    await assert.rejects(writeReview("o/r", "v1.0.0", "t", fetcher), /HTTP 404/u);
    assert.deepEqual(sent, []);
  });
});
