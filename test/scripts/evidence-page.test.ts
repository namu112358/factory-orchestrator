import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { evidencePage, fittingPage, type Take } from "../../scripts/evidence-page.ts";

const commits = { before: "aaa", after: "bbb" };
const take = (...webps: string[]): Take => ({
  shots: webps.map((webp, i) => ({ label: `手順${i + 1}`, webp })),
});
const images = (html: string): string[] =>
  [...html.matchAll(/base64,([^"]+)"/gu)].map((m) => m[1] ?? "");

describe("変更前と変更後の証拠", () => {
  it("変わった場面だけを並べ、変わらない場面は名前だけにする", () => {
    const html = evidencePage(
      [
        { name: "変わる", before: take("OLD"), after: take("NEW") },
        { name: "同じ", before: take("SAME"), after: take("SAME") },
      ],
      commits,
    );
    assert.deepEqual(images(html), ["OLD", "NEW"]);
    assert.match(html, /変わらなかった場面<\/h2><p>同じ</u);
  });

  it("変わった場面の中の同じ手順は、画像を 1 枚にする", () => {
    const html = evidencePage(
      [{ name: "操作", before: take("A", "B"), after: take("A", "C") }],
      commits,
    );
    assert.deepEqual(images(html), ["A", "B", "C"]);
  });

  it("変更前にできない操作は、画像の代わりに、できなくなった所と理由を出す", () => {
    const before = { ...take("A"), failed: "<button> が無い" };
    const html = evidencePage([{ name: "新しい操作", before, after: take("A", "B") }], commits);
    assert.deepEqual(images(html), ["A", "B"]);
    assert.match(html, /手順2<\/h3>\n.*ここでできなくなりました: &lt;button&gt; が無い/u);
  });

  it("前後のどちらでもできない場面は、変わらなかったことにせず、理由を出す", () => {
    const pair = (before: string, after: string) => ({
      name: "壊れた",
      before: { ...take("A"), failed: before },
      after: { ...take("A"), failed: after },
    });
    for (const [before, after] of [
      ["x", "x"],
      ["x", "y"],
    ] as const) {
      const html = evidencePage([pair(before, after)], commits);
      assert.doesNotMatch(html, /変わらなかった場面/u);
      assert.match(
        html,
        new RegExp(`変更前</figcaption><p>ここでできなくなりました: ${before}`, "u"),
      );
      assert.match(
        html,
        new RegExp(`変更後</figcaption><p>ここでできなくなりました: ${after}`, "u"),
      );
    }
  });

  it("どの場面も変わらなければ、そう書く", () => {
    const html = evidencePage([{ name: "同じ", before: take("A"), after: take("A") }], commits);
    assert.match(html, /見た目の変わった場面はありません/u);
  });

  it("長すぎるときは、置ける長さに収まるまで画像を縮め、収まらなければ投げる", async () => {
    const pairs = [
      { name: "大きい", before: take("A".repeat(600_000)), after: take("B".repeat(600_000)) },
    ];
    const shrink = (image: string, scale: number): Promise<string> =>
      Promise.resolve(image.slice(0, Math.round(image.length * scale * scale)));
    const html = await fittingPage(pairs, commits, shrink);
    assert.ok(html.length > 500_000 && html.length <= 900_000, String(html.length));
    assert.equal(await fittingPage([], commits, shrink), evidencePage([], commits));
    const stuck = (image: string): Promise<string> => Promise.resolve(image);
    await assert.rejects(fittingPage(pairs, commits, stuck), /長すぎて/u);
  });
});
