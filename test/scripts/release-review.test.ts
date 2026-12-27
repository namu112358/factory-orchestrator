import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  lastTag,
  MARKER,
  pickSamples,
  pullNumbers,
  reviewComment,
  writeReview,
} from "../../scripts/release-review.ts";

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
  const source = { repository: "o/r", samples: [] };

  it("大きい変更とリスクが高い変更を畳まずに出し、区分の無い PR を畳み、残りは数だけにする", () => {
    const text = reviewComment(
      [
        pull(1, "区分: 小さい — x"),
        pull(2, "区分: 大きい — 担当者が替わる"),
        pull(3, "区分: 守りを弱める — 上限が増える"),
        pull(4, "区分: 見えないがリスクが高い — 判定が変わる"),
        pull(5, "区分なし"),
        pull(6, "区分: 変わらない — y"),
      ],
      source,
    );
    assert.ok(text.startsWith(MARKER));
    const order = ["| #2 |", "| #3 |", "| #4 |", "<details>", "- #5 題5"].map((s) =>
      text.indexOf(s),
    );
    assert.ok(!order.includes(-1));
    assert.deepEqual(
      order,
      order.toSorted((a, b) => a - b),
    );
    assert.match(text, /小さい変更が 1 件、動きの変わらない変更が 1 件/u);
    assert.doesNotMatch(text, /#1 |#6 /u);
  });

  it("大きい変更が無ければ、無いと書く", () => {
    assert.match(reviewComment([], source), /区分が「大きい」の PR はありません/u);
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
      source,
    );
    assert.ok(text.includes(String.raw`a \| b`));
    assert.doesNotMatch(text, /@someone|&#64;|[^\\]<img|[^\\]\[x|https:\/\/|www\./u);
  });
});

describe("持ち主のレビューが無い PR の抜き取り", () => {
  const pulls = [1, 2, 3, 4, 5].map((number) => ({ number, title: `題${number}`, body: "" }));
  const pick = async (from: typeof pulls, answered: readonly number[] = []) => {
    const read: number[] = [];
    const picked = await pickSamples(from, "v1.0.0", (number) => {
      read.push(number);
      return Promise.resolve(answered.includes(number));
    });
    return { read, picked: picked.map((p) => p.number) };
  };

  it("3 件を選び、書き直しても、持ち主が答えた PR が増えても、残りの選び方は変わらない", async () => {
    const first = await pick(pulls);
    assert.equal(first.picked.length, 3);
    assert.deepEqual((await pick(pulls.toReversed())).picked, first.picked);
    const later = await pick(pulls, [first.picked[0]!]);
    assert.deepEqual(later.picked.slice(0, 2), first.picked.slice(1));
  });

  it("足りたら、残りの PR のレビューは読まない", async () => {
    const { read, picked } = await pick(pulls);
    assert.deepEqual(read, picked);
  });

  it("持ち主が全部に答えていれば、出さない", async () => {
    const { picked } = await pick(pulls, [1, 2, 3, 4, 5]);
    assert.deepEqual(picked, []);
    assert.doesNotMatch(reviewComment(pulls, { repository: "o/r", samples: [] }), /抜き取り/u);
  });

  it("押すと、目的と受入条件の入った Issue の下書きが開く", () => {
    const text = reviewComment(pulls, { repository: "o/r", samples: pulls.slice(0, 1) });
    const url = new URL(/\((https:[^)]+)\)/u.exec(text)![1]!);
    assert.equal(url.origin + url.pathname, "https://github.com/o/r/issues/new");
    assert.match(url.searchParams.get("title")!, /#1 /u);
    assert.match(url.searchParams.get("body")!, /^## 目的\n[^]*^## 受入条件\n/mu);
  });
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
      "/pulls/2/reviews": [{ state: "APPROVED", user: { login: "pullfrog[bot]" } }],
      "/pulls/2": { number: 2, title: "a", body: "区分: 大きい — b" },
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

  it("持ち主のレビューだけを、人の答えに数える", async () => {
    const byBot = github({});
    await writeReview("o/r", "v1.0.0", "t", byBot.fetcher);
    assert.match(byBot.sent[0]!.body, /抜き取り（1 件）/u);
    const byOwner = github({ "/pulls/2/reviews": [{ state: "APPROVED", user: { login: "o" } }] });
    await writeReview("o/r", "v1.0.0", "t", byOwner.fetcher);
    assert.doesNotMatch(byOwner.sent[0]!.body, /抜き取り/u);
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
