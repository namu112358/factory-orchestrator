/** 見本の管理画面（scripts/console-demo.ts）を操作して、場面ごとの画像を撮る */
import { existsSync } from "node:fs";

import { type Browser, chromium, type Page } from "playwright-core";

import { type Demo, startDemo } from "./console-demo.ts";
import type { Scene } from "./console-scenes.ts";
import type { Encode, Shot, Take } from "./evidence-page.ts";

const TIMEOUT_MS = 10_000;
/** クラウドの環境と、GitHub Actions の ubuntu-latest に、初めからあるもの */
const BROWSERS = ["/opt/pw-browsers/chromium", "/usr/bin/google-chrome"];

export const launchBrowser = (): Promise<Browser> => {
  const executablePath = process.env.CHROMIUM_PATH ?? BROWSERS.find((path) => existsSync(path));
  if (executablePath === undefined) throw new Error("Chromium が無い（CHROMIUM_PATH で指す）");
  return chromium.launch({ executablePath });
};

/** 操作で書いた時刻は、撮るたびに変わる。前後を比べられるように、始めた後の時刻を同じ値にそろえる */
async function steadyTimes(page: Page, startedAt: number): Promise<void> {
  await page.route("**/api/**", async (route) => {
    const response = await route.fetch();
    const text = await response.text();
    const body = text.replaceAll(/(?<=:)\d{13}(?=[,}])/gu, (ms) =>
      Number(ms) >= startedAt ? String(Date.UTC(2026, 11, 24, 3, 0)) : ms,
    );
    await route.fulfill({ response, body });
  });
}

/** ブラウザの中で動く。道具の型に DOM を入れないので、文字列で渡す */
const TO_WEBP = `async (data, scale) => {
  const image = new Image();
  // 撮ったままの PNG も渡る。形式は、ブラウザが中身から見分ける
  image.src = "data:image/webp;base64," + data;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  const context = canvas.getContext("2d");
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/webp", 0.6).split(",")[1];
}`;

/** 画像を WebP に縮める。画像の道具を足さずに、撮るブラウザの canvas を使う */
export async function encoder(browser: Browser): Promise<Encode> {
  const page = await browser.newPage();
  return (image, scale) =>
    page.evaluate<string>(`(${TO_WEBP})(${JSON.stringify(image)}, ${scale})`);
}

async function shoot(page: Page, label: string, encode: Encode): Promise<Shot> {
  await page.waitForLoadState("networkidle");
  const png = await page.screenshot({ fullPage: true, animations: "disabled" });
  return { label, webp: await encode(png.toString("base64"), 1) };
}

async function take(page: Page, url: string, scene: Scene, encode: Encode): Promise<Take> {
  const shots: Shot[] = [];
  try {
    await page.goto(`${url}/auth/login`);
    await page.goto(`${url}${scene.path}`);
    for (const { label, act } of scene.steps) {
      await page.waitForLoadState("networkidle");
      await act?.(page);
      shots.push(await shoot(page, label, encode));
    }
    return { shots };
  } catch (error) {
    const [reason = ""] = String(error instanceof Error ? error.message : error).split("\n");
    return { shots, failed: reason };
  }
}

type Camera = { browser: Browser; encode: Encode };

async function takeOn({ browser, encode }: Camera, demo: Demo, scene: Scene): Promise<Take> {
  const context = await browser.newContext({
    // 高さは、ダイアログの後ろの幕が画面の全体に掛かるだけ取る
    viewport: { width: scene.narrow === true ? 390 : 800, height: 1400 },
    deviceScaleFactor: 2,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(TIMEOUT_MS);
    await steadyTimes(page, demo.startedAt);
    return await take(page, demo.url, scene, encode);
  } finally {
    await context.close();
  }
}

/** 操作の結果を次の場面に持ち込まないように、操作のある場面は 1 つずつ、見本を作り直して撮る */
export async function takeAll(
  camera: Camera,
  scenes: readonly Scene[],
  from: { root: string; older: boolean },
): Promise<Map<string, Take>> {
  const acts = (scene: Scene): boolean => scene.steps.some((step) => step.act !== undefined);
  const groups = [scenes.filter((s) => !acts(s)), ...scenes.filter(acts).map((s) => [s])];
  const taken = new Map<string, Take>();
  for (const group of groups.filter((g) => g.length > 0)) {
    const demo = await startDemo(from);
    try {
      for (const scene of group) taken.set(scene.name, await takeOn(camera, demo, scene));
    } finally {
      await demo.close();
    }
  }
  return taken;
}
