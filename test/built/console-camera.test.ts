/**
 * 証拠に撮る場面（scripts/console-scenes.ts）が、今の管理画面で最後まで撮れること。撮れない場面が残ると、
 * 次に画面を変える PR で、証拠が付かない
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { encoder, launchBrowser, takeAll } from "../../scripts/console-camera.ts";
import { SCENES } from "../../scripts/console-scenes.ts";

const root = join(import.meta.dirname, "..", "..");
let browser: Awaited<ReturnType<typeof launchBrowser>>;

before(async () => {
  browser = await launchBrowser();
});
after(() => browser.close());

describe("証拠に撮る場面", () => {
  it("どの場面も、手順の数だけ画像が撮れる", async () => {
    const camera = { browser, encode: await encoder(browser) };
    const taken = await takeAll(camera, SCENES, { root, older: false });
    for (const { name, steps } of SCENES) {
      const take = taken.get(name);
      assert.equal(take?.failed, undefined, name);
      assert.equal(take?.shots.length, steps.length, name);
      assert.ok(
        take?.shots.every((shot) => shot.webp.startsWith("UklGR")),
        "WebP になっている",
      );
    }
  });

  it("無いボタンを押す場面は、撮れた所までと理由を返す", async () => {
    const camera = { browser, encode: await encoder(browser) };
    const missing = {
      name: "無い",
      path: "/",
      steps: [
        { label: "開く" },
        { label: "押す", act: () => Promise.reject(new Error("ボタンが無い\n詳しい記録")) },
      ],
    };
    const taken = await takeAll(camera, [missing], { root, older: true });
    assert.equal(taken.get("無い")?.failed, "ボタンが無い");
    assert.equal(taken.get("無い")?.shots.length, 1);
  });
});
