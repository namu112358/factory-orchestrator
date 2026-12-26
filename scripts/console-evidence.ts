/**
 * 管理画面の変更前と変更後を、同じ見本・同じ操作で撮り、1 つの HTML にまとめる（docs/jobs/implement.md の「証拠を付ける」）。
 *
 *   pnpm run console:evidence [--base origin/main] [--out /tmp/evidence.html] [--only 起動先]
 *
 * 変更前は base との merge-base を別の作業木に出して組み立てる。変更後は今の作業木（commit していない変更も入る）。
 * ブラウザは /opt/pw-browsers/chromium（クラウドの環境にある）か、CHROMIUM_PATH のものを使う
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Browser, chromium, type Page } from "playwright-core";

import { readArgs } from "./args.ts";
import { type Demo, startDemo } from "./console-demo.ts";
import { type Scene, SCENES } from "./console-scenes.ts";
import {
  evidencePage,
  MAX_EVIDENCE_CHARS,
  type Pair,
  type Shot,
  type Take,
} from "./evidence-page.ts";
import { tempDir, writeInside } from "./paths.ts";

const ROOT = join(import.meta.dirname, "..");
const USAGE = "[--base origin/main] [--out /tmp/evidence.html] [--only 場面の名前の一部]";
/** git は PATH から探さない（scripts/debt-gate.ts と同じ理由） */
const GIT = "/usr/bin/git";
const TIMEOUT_MS = 10_000;

const git = (...args: string[]): string =>
  execFileSync(GIT, args, { cwd: ROOT, encoding: "utf8" }).trim();

const build = (root: string): void => {
  execFileSync(process.execPath, ["--run", "build:console"], { cwd: root, stdio: "ignore" });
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

type Encode = (image: string, scale: number) => Promise<string>;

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
async function encoder(browser: Browser): Promise<Encode> {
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
async function takeAll(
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

async function withBase<T>(commit: string, run: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "console-base-"));
  try {
    git("worktree", "add", "--detach", "--quiet", root, commit);
    execFileSync("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], {
      cwd: root,
      stdio: "ignore",
    });
    build(root);
    return await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
    git("worktree", "prune");
  }
}

const SCALES = [0.7, 0.5, 0.35];

/** PR に置ける長さに収まるまで、画像を縮める。それでも長ければ投げる */
async function fittingPage(
  pairs: readonly Pair[],
  commits: Parameters<typeof evidencePage>[1],
  encode: Encode,
): Promise<string> {
  const full = evidencePage(pairs, commits);
  if (full.length <= MAX_EVIDENCE_CHARS) return full;
  for (const scale of SCALES) {
    const shrink = async (taken: Take): Promise<Take> => ({
      ...taken,
      shots: await Promise.all(
        taken.shots.map(async (shot) => ({ ...shot, webp: await encode(shot.webp, scale) })),
      ),
    });
    const smaller = await Promise.all(
      pairs.map(async ({ name, before, after }) => ({
        name,
        before: await shrink(before),
        after: await shrink(after),
      })),
    );
    const html = evidencePage(smaller, commits);
    if (html.length <= MAX_EVIDENCE_CHARS) return html;
  }
  throw new Error(
    `長すぎて PR に置けません（${MAX_EVIDENCE_CHARS} 文字まで）。--only で場面を絞る`,
  );
}

const { values } = readArgs(
  {
    options: {
      base: { type: "string", default: "origin/main" },
      out: { type: "string", default: join(tempDir(process.env), "evidence.html") },
      only: { type: "string", default: "" },
    },
  },
  USAGE,
);
const scenes = SCENES.filter((scene) => scene.name.includes(values.only));
if (scenes.length === 0) throw new Error(`「${values.only}」を含む場面がありません`);
const before = git("merge-base", values.base, "HEAD");
const dirty = git("status", "--porcelain") === "" ? "" : "（commit していない変更を含む）";
build(ROOT);
const executablePath = process.env.CHROMIUM_PATH ?? "/opt/pw-browsers/chromium";
const browser = await chromium.launch({ executablePath });
try {
  const encode = await encoder(browser);
  const camera = { browser, encode };
  console.log("変更前を撮っています");
  const old = await withBase(before, (root) => takeAll(camera, scenes, { root, older: true }));
  console.log("変更後を撮っています");
  const now = await takeAll(camera, scenes, { root: ROOT, older: false });
  const none: Take = { shots: [] };
  const pairs = scenes.map(({ name }) => ({
    name,
    before: old.get(name) ?? none,
    after: now.get(name) ?? none,
  }));
  const commits = { before, after: `${git("rev-parse", "HEAD")}${dirty}` };
  const html = await fittingPage(pairs, commits, encode);
  writeInside(values.out, tempDir(process.env), html);
  console.log(`書きました: ${values.out}（${html.length} 文字）`);
  const broken = pairs.filter((pair) => pair.after.failed !== undefined);
  for (const { name, after } of broken) console.error(`変更後でできない: ${name}: ${after.failed}`);
  if (broken.length > 0) process.exitCode = 1;
} finally {
  await browser.close();
}
