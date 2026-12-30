/**
 * 管理画面の左のメニューと、画面を分ける前の URL（console/src/components/console-frame.tsx・console/src/routes/index.tsx）
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminApi,
  MODES,
  modesAnswer,
  openAt,
  portOf,
  PORTS,
  portsAnswer,
  repository,
} from "./support.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("前の URL", () => {
  it.each([
    ["/", "/", {}],
    ["/?account=acme", "/", { account: "acme" }],
    ["/?account=acme&repository=Acme%2Fapp", "/", { account: "acme", repository: "Acme/app" }],
    ["/?repository=Acme%2Fapp&list=true", "/repositories", { repository: "Acme/app" }],
    ["/?list=true", "/repositories", {}],
    ["/status?account=acme", "/status", { account: "acme" }],
    ["/history", "/timeline", { kind: "mode", all: true }],
    [
      "/history?account=acme&repository=Acme%2Fapp",
      "/timeline",
      { account: "acme", repository: "Acme/app", kind: "mode", all: true },
    ],
    ["/timeline?kind=other&all=1", "/timeline", {}],
    ["/labels?repository=Acme%2Fapp", "/labels", { repository: "Acme/app" }],
    ["/connections", "/connections", {}],
    ["/apps", "/apps", {}],
  ])("%s は %s に着く", async (old, pathname, search) => {
    adminApi();
    const router = await openAt(old);
    await screen.findByRole("navigation");
    expect(router.state.location.pathname).toBe(pathname);
    expect(router.state.location.search).toEqual(search);
  });
});

describe("メニュー", () => {
  it("効く範囲ごとの 3 つのまとまりに分け、今の画面に印を付ける", async () => {
    adminApi();
    await openAt("/ports");
    const menu = within(await screen.findByRole("navigation", { name: "画面" }));
    await menu.findByRole("link", { name: "GitHub App" });
    const groups = menu.getAllByRole("list").map((list) => [
      list.getAttribute("aria-label"),
      ...within(list)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ]);
    expect(groups).toEqual([
      ["見る", "ホーム", "Issue の状況", "動きの記録"],
      ["このリポジトリの設定", "動かし方と枠", "起動用 API", "ラベル付け"],
      ["アカウント全体", "連携", "リポジトリの一覧", "GitHub App"],
    ]);
    expect(menu.getByRole("link", { current: "page" }).textContent).toBe("起動用 API");
    await userEvent.click(menu.getByRole("link", { name: "ホーム" }));
    await screen.findByRole("heading", { level: 1, name: "ホーム" });
    expect(menu.getByRole("link", { current: "page" }).textContent).toBe("ホーム");
  });

  it("どの画面でも、選んでいるリポジトリの気がかりを直す画面の行に、ほかのリポジトリの分を一覧の行に、印で出す", async () => {
    const tool = { name: "CI", state: "missing", at: null, note: null };
    const repositories = [
      repository({ repository: "Acme/a", tools: [tool] }),
      repository({ repository: "Acme/b" }),
      repository({ repository: "Acme/c" }),
    ];
    const ports = [portOf({ repository: "acme/b", current: false })];
    adminApi()
      .on(`GET ${MODES}`, modesAnswer({ repositories }))
      .on(`GET ${PORTS}`, portsAnswer({ ports }));
    const list = "リポジトリの一覧気がかりのあるリポジトリ 2 件";
    const rows = async () => {
      const menu = within(await screen.findByRole("navigation", { name: "画面" }));
      await menu.findByText("気がかりのあるリポジトリ 2 件");
      return menu
        .getAllByRole("link")
        .map((link) => link.textContent)
        .filter((text) => /^(?:動かし方|起動用|リポジトリの)/u.test(text));
    };
    await openAt("/connections?repository=Acme%2Fa");
    expect(await rows()).toEqual(["動かし方と枠a: ツール 1 つが未着", "起動用 API", list]);
    cleanup();
    await openAt("/status?repository=Acme%2Fb");
    expect(await rows()).toEqual(["動かし方と枠", "起動用 APIb: 起動用 API 1 件が要確認", list]);
  });

  it("狭い画面では、ボタンで開き、画面を選ぶと閉じる", async () => {
    adminApi();
    const router = await openAt("/settings", { narrow: true });
    const open = await screen.findByRole("button", { name: "メニュー" });
    expect(screen.queryByRole("link", { name: "動きの記録" })).toBeNull();
    await userEvent.click(open);
    await userEvent.click(await screen.findByRole("link", { name: "動きの記録" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(router.state.location.pathname).toBe("/timeline");
    expect(screen.getByRole("heading", { name: "動きの記録" })).toBeTruthy();
  });

  it("広い画面では、置いたままにし、ボタンで隠せる。隠した間は、キーボードでも入れない", async () => {
    adminApi();
    await openAt("/settings");
    const link = await screen.findByRole("link", { name: "動きの記録" });
    expect(link.closest("[inert]")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "メニュー" }));
    expect(link.closest("[inert]")).not.toBeNull();
  });
});
