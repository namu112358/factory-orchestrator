/**
 * 「動かし方と枠」の画面の「手元の検査（Local CI）」（console/src/components/local-ci-choice.tsx）
 */
import { focusManager } from "@tanstack/react-query";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, MODES, modesAnswer, openAt, repository } from "./support.tsx";

const PATH = "/api/accounts/acme/local-ci";
const AT = 1_800_000_000_000;

const answer = (mode: string, row: Record<string, unknown> = {}) => ({
  repositories: [
    { repository: "Acme/app", admin: true, mode, changed_by: null, changed_at: null, ...row },
  ],
});

const section = () => screen.findByRole("region", { name: "手元の検査（Local CI）" });
const button = async (name: string) =>
  within(await section()).findByRole<HTMLButtonElement>("button", { name });
const pressed = async () =>
  within(await section())
    .getAllByRole("button")
    .filter((one) => one.getAttribute("aria-pressed") === "true")
    .map((one) => one.textContent);
const text = async () => (await section()).textContent;

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("手元の検査（Local CI）", () => {
  it("off と observe だけを並べ、今のモードを出す", async () => {
    adminApi().on(`GET ${PATH}`, answer("off"));
    await openAt("/settings");
    await button("off");
    const names = within(await section()).getAllByRole("button");
    expect(names.map((one) => one.textContent)).toEqual(["off", "observe"]);
    expect(await pressed()).toEqual(["off"]);
    expect(await text()).not.toContain("最後に変えた");
  });

  it("observe にするときは、起きることを確かめてから送り、変えた人を出す", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer("off"))
      .on(`PUT ${PATH}`, { changed: true, mode: "observe" });
    await openAt("/settings");
    await userEvent.click(await button("observe"));
    const dialog = await screen.findByRole("alertdialog");
    for (const word of [
      "local-ci.json",
      "検査が落ちた記録でも",
      "公開のリポジトリではだれでも読めます",
      "マージの条件は変わりません",
    ]) {
      expect(dialog.textContent).toContain(word);
    }
    await userEvent.click(within(dialog).getByRole("button", { name: "やめる" }));
    expect(fake.sent).toEqual([]);
    expect(await pressed()).toEqual(["off"]);

    await userEvent.click(await button("observe"));
    fake.on(`GET ${PATH}`, answer("observe", { changed_by: "boss", changed_at: AT }));
    await userEvent.click(await screen.findByRole("button", { name: "「observe」にする" }));
    await waitFor(async () => expect(await pressed()).toEqual(["observe"]));
    expect(fake.sent).toMatchObject([
      { path: PATH, body: { repository: "Acme/app", mode: "observe", shown: "off" } },
    ]);
    expect(await screen.findByText(/最後に変えた: .*boss/u)).toBeTruthy();
  });

  it("off に戻すのは、確かめずにすぐ送る", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer("observe"))
      .on(`PUT ${PATH}`, { changed: true, mode: "off" });
    await openAt("/settings");
    await userEvent.click(await button("off"));
    await waitFor(() => expect(fake.sent).toMatchObject([{ body: { mode: "off" } }]));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("確かめている間にほかの人が observe にしても、開いたときの値を送り、今のモードを出す", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer("off"))
      // もう頼んだモードなら、サーバーは古い画面でも断らない
      .on(`PUT ${PATH}`, { changed: false, mode: "observe" });
    await openAt("/settings");
    await userEvent.click(await button("observe"));
    await screen.findByRole("alertdialog");
    fake.on(`GET ${PATH}`, answer("observe", { changed_by: "other", changed_at: AT }));
    // 読んだばかりの値は読み直さないので、時計を進めてから画面に戻る
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await waitFor(() => expect(document.body.textContent).toMatch(/最後に変えた: .*other/u));
    await userEvent.click(screen.getByRole("button", { name: "「observe」にする" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(await pressed()).toEqual(["observe"]);
    expect(fake.sent).toMatchObject([{ body: { mode: "observe", shown: "off" } }]);
  });

  it("書けなければ、理由を出し、今のモードのままにする", async () => {
    adminApi()
      .on(`GET ${PATH}`, answer("off"))
      .on(`PUT ${PATH}`, { error: "読み直してください" }, 409);
    await openAt("/settings");
    await userEvent.click(await button("observe"));
    await userEvent.click(await screen.findByRole("button", { name: "「observe」にする" }));
    expect(await screen.findByText("読み直してください")).toBeTruthy();
    expect(await pressed()).toEqual(["off"]);
  });

  it("管理しない人は変えられない", async () => {
    adminApi().on(`GET ${PATH}`, answer("off", { admin: false }));
    await openAt("/settings");
    expect((await button("observe")).disabled).toBe(true);
    expect(await text()).toContain("Admin の権限を持つ人だけ");
  });

  it("止めている間は、選んでいても効かないことを出す", async () => {
    adminApi()
      .on(`GET ${PATH}`, answer("observe"))
      .on(`GET ${MODES}`, modesAnswer({ repositories: [repository({ mode: "paused" })] }));
    await openAt("/settings");
    await waitFor(async () => expect(await text()).toContain("「off」と同じです"));
  });

  it("読めないときは、どのモードかを言わず、「レビューする対象」は止めない", async () => {
    adminApi()
      .on(`GET ${PATH}`, { error: "表がありません" }, 503)
      .on("GET /api/accounts/acme/merge", {
        repositories: [
          {
            repository: "Acme/app",
            admin: true,
            value: "behavior",
            target: "behavior",
            costs_wait: false,
            per_day: null,
            auto_start: "standard",
            unread: false,
            changed_by: null,
            changed_at: null,
          },
        ],
      });
    await openAt("/settings");
    expect(await within(await section()).findByText("表がありません")).toBeTruthy();
    expect(within(await section()).queryAllByRole("button", { name: /off|observe/u })).toEqual([]);
    const merge = await screen.findByRole("region", { name: "レビューする対象" });
    const now = await within(merge).findByRole("button", { name: "振る舞いの変更" });
    expect(now.getAttribute("aria-pressed")).toBe("true");
    expect(now.getAttribute("aria-disabled")).not.toBe("true");
  });
});
