import type { Page } from "playwright-core";

/**
 * 管理画面の証拠（scripts/console-evidence.ts）に撮る場面。画面や操作を足す PR は、その場面をここに足す。
 * 変更前の版でも同じ場面を撮るので、変更前に無い画面・操作は「できない」と出る
 */
type Step = { label: string; act?: (page: Page) => Promise<unknown> };
export type Scene = { name: string; path: string; steps: readonly Step[]; narrow?: boolean };

const card = (page: Page, repository: string) =>
  page.locator("[data-slot=card]").filter({ has: page.getByRole("heading", { name: repository }) });

export const SCENES: readonly Scene[] = [
  { name: "リポジトリ", path: "/", steps: [{ label: "開く" }] },
  { name: "リポジトリ（スマートフォンの幅）", path: "/", steps: [{ label: "開く" }], narrow: true },
  { name: "切り替えの記録", path: "/history", steps: [{ label: "開く" }] },
  { name: "ラベル付け", path: "/labels", steps: [{ label: "開く" }] },
  { name: "GitHub App", path: "/apps", steps: [{ label: "開く" }] },
  {
    name: "起動先を登録する",
    path: "/",
    steps: [
      {
        label: "「起動先を登録」を押す",
        act: (page) =>
          card(page, "acme/website").getByRole("button", { name: "起動先を登録" }).click(),
      },
      {
        label: "URL とトークンを入れる",
        act: async (page) => {
          await page
            .getByLabel("起動の URL")
            .fill("https://api.anthropic.com/v1/claude_code/routines/demo/fire");
          await page.getByLabel("トークン").fill("demo-token-EF56");
        },
      },
      {
        label: "「登録する」を押す",
        act: async (page) => {
          await page.getByRole("button", { name: "登録する" }).click();
          await page.getByRole("dialog").waitFor({ state: "detached" });
        },
      },
    ],
  },
  {
    name: "リポジトリを動かす",
    path: "/",
    steps: [
      {
        label: "「動かす」を押す",
        act: async (page) => {
          await card(page, "acme/legacy").getByRole("button", { name: "動かす" }).click();
          await page.getByRole("alertdialog").waitFor();
        },
      },
      {
        label: "「このまま動かす」を押す",
        act: async (page) => {
          await page.getByRole("button", { name: "このまま動かす" }).click();
          await page.getByRole("alertdialog").waitFor({ state: "detached" });
        },
      },
      {
        label: "切り替えの記録を見る",
        act: (page) => page.getByRole("link", { name: "切り替えの記録" }).click(),
      },
    ],
  },
];
