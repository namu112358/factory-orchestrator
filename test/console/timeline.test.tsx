/**
 * 管理画面の「動きの記録」（console/src/routes/timeline.tsx）と、ホームの「最近の動き」
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, MODES, modesAnswer, openAt, RECENT, repository } from "./support.tsx";

const path = (query: Record<string, string>) =>
  `GET /api/accounts/acme/timeline?${new URLSearchParams(query)}`;
const NAME = "Acme/app";

const record = (kind: string, id: number) => ({
  kind,
  id: `${kind}/${id}`,
  at: 1_800_000_000_000 - id,
  repository: NAME,
});
const run = (issue: number, over: object = {}) => ({
  ...record("run", issue),
  issue,
  title: `題 ${issue}`,
  job: "implement",
  end: null,
  ...over,
});
const merge = (pr: number, over: object = {}) => ({
  ...record("merge", pr),
  pr,
  title: null,
  by_person: false,
  ...over,
});
const change = (id: number, over: object = {}) => ({
  ...record("mode", id),
  from_mode: "shadow",
  to_mode: "live",
  changed_by: "boss",
  ...over,
});
const page = (items: unknown[], next: string | null = null) => ({ items, next });

const rows = async () =>
  within(await screen.findByRole("main"))
    .getAllByRole("listitem")
    .map((row) => row.textContent);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("動きの記録", () => {
  it("起動・マージ・切り替えを、終わり方と、人の手を通ったかと一緒に出す", async () => {
    adminApi().on(
      `GET ${RECENT}`,
      page([
        run(3),
        run(4, { title: null, end: "PR を作った" }),
        merge(7, { title: "直し", by_person: true }),
        merge(8),
        change(1),
      ]),
    );
    await openAt("/timeline");
    const link = await screen.findByRole("link", { name: "#3 題 3" });
    expect(link.getAttribute("href")).toBe("https://github.com/Acme/app/issues/3");
    const pull = screen.getByRole("link", { name: "#7 直し" });
    expect(pull.getAttribute("href")).toBe("https://github.com/Acme/app/pull/7");
    const [running, ended, byPerson, auto, changed] = await rows();
    expect(running).toMatch(/#3 題 3実装動いている/u);
    expect(ended).toMatch(/^#4実装.*PR を作った$/u);
    expect(byPerson).toContain("人が承認かマージをした");
    expect(auto).toMatch(/^#8人の操作なし/u);
    expect(changed).toMatch(/^shadowrunning.*boss$/u);
  });

  it("種類で絞り、絞りを URL に残す", async () => {
    adminApi()
      .on(`GET ${RECENT}`, page([run(3), change(1)]))
      .on(path({ repository: NAME, kind: "mode" }), page([change(1)]));
    const router = await openAt("/timeline");
    await screen.findByRole("link", { name: "#3 題 3" });
    await userEvent.click(screen.getByRole("button", { name: "切り替え" }));
    await waitFor(() => expect(screen.queryByRole("link", { name: "#3 題 3" })).toBeNull());
    expect(await rows()).toHaveLength(1);
    expect(router.state.location.search).toEqual({ kind: "mode" });
    await userEvent.click(screen.getByRole("button", { name: "すべて" }));
    expect(await screen.findByRole("link", { name: "#3 題 3" })).toBeTruthy();
    expect(router.state.location.search).toEqual({});
  });

  it("続きを読むと、前の分を残して古いほうを足し、終わりまで読んだらボタンを消す", async () => {
    adminApi()
      .on(`GET ${RECENT}`, page([run(1)], "here"))
      .on(path({ repository: NAME, before: "here" }), page([run(2)]));
    await openAt("/timeline");
    await userEvent.click(await screen.findByRole("button", { name: "続きを読む" }));
    await screen.findByRole("link", { name: "#2 題 2" });
    expect(await rows()).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "続きを読む" })).toBeNull();
  });

  it("記録が無ければ、無いと出す", async () => {
    adminApi().on(path({ repository: NAME, kind: "merge" }), page([]));
    await openAt("/timeline");
    expect(await screen.findByText("動きの記録は、まだありません。")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "マージ" }));
    expect(await screen.findByText("マージの記録は、まだありません。")).toBeTruthy();
  });

  it("前の「切り替えの記録」の URL は、すべてのリポジトリの切り替えを名前と出し、リポジトリを選ぶと 1 つに絞る", async () => {
    const site = "Acme/site";
    adminApi()
      .on(
        `GET ${MODES}`,
        modesAnswer({ repositories: [repository(), repository({ repository: site })] }),
      )
      .on(path({ kind: "mode" }), page([change(1), change(2, { repository: "Acme/gone" })]))
      .on(path({ repository: site, kind: "mode" }), page([change(3, { repository: site })]));
    const router = await openAt("/history");
    expect(await screen.findByText(/Acme\/gone/u)).toBeTruthy();
    expect(screen.getByRole("switch", { name: "すべてのリポジトリ" }).ariaChecked).toBe("true");
    await userEvent.click(await screen.findByRole("combobox", { name: /^リポジトリ: /u }));
    await userEvent.click(await screen.findByRole("option", { name: /^site/u }));
    await waitFor(() => expect(screen.queryByText(/Acme\/gone/u)).toBeNull());
    expect(await rows()).toHaveLength(1);
    expect(router.state.location.search).toEqual({
      account: "acme",
      repository: site,
      kind: "mode",
    });
  });
});

describe("ホームの「最近の動き」", () => {
  it("先頭の 4 件と、動きの記録へのリンクを出す", async () => {
    adminApi().on(`GET ${RECENT}`, page([1, 2, 3, 4, 5].map((issue) => run(issue))));
    await openAt("/");
    const card = within(await screen.findByRole("region", { name: "最近の動き" }));
    await card.findByRole("link", { name: "#4 題 4" });
    expect(card.getAllByRole("listitem")).toHaveLength(4);
    const link = card.getByRole("link", { name: "動きの記録へ" });
    expect(link.getAttribute("href")).toMatch(/^\/timeline/u);
  });

  it("無ければ無いと、読めなければ読めないと出す", async () => {
    const api = adminApi();
    await openAt("/");
    const card = async () => within(await screen.findByRole("region", { name: "最近の動き" }));
    expect(await (await card()).findByText("まだ記録がありません。")).toBeTruthy();
    cleanup();
    api.on(`GET ${RECENT}`, { error: "読めません" }, 500);
    await openAt("/");
    expect(await (await card()).findByText("最近の動きを読めませんでした。")).toBeTruthy();
  });
});
