/**
 * 「動かし方と枠」の画面の「レビューする対象」（console/src/components/merge-mode-choice.tsx）
 */
import { focusManager } from "@tanstack/react-query";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const PATH = "/api/accounts/acme/merge";
const AT = 1_800_000_000_000;
const LABELS = ["すべて", "振る舞いの変更", "高危険度のみ", "不可逆のみ"];

const answer = (row: Record<string, unknown> = {}) => ({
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
      ...row,
    },
  ],
});
const HOTL = { value: "hotl", target: "high-risk", costs_wait: true };

const section = () => screen.findByRole("region", { name: "レビューする対象" });
const button = async (name: string) =>
  within(await section()).findByRole<HTMLButtonElement>("button", { name });
const pressed = async () => {
  const buttons = within(await section()).getAllByRole("button");
  return buttons
    .filter((one) => one.getAttribute("aria-pressed") === "true")
    .map((one) => one.textContent);
};
const text = async () => (await section()).textContent;

/** 確かめの画面を、確かめ終えて送る */
async function confirm(name: string) {
  const dialog = await screen.findByRole("alertdialog");
  for (const check of within(dialog).getAllByRole("checkbox")) await userEvent.click(check);
  await userEvent.click(within(dialog).getByRole("button", { name: `「${name}」にする` }));
}

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("レビューする対象", () => {
  it("4 つを確認の多い順に並べ、今の段と、最後に変えた人を出す", async () => {
    adminApi().on(`GET ${PATH}`, answer({ changed_by: "boss", changed_at: AT }));
    await openAt("/settings");
    await button("すべて");
    const names = within(await section()).getAllByRole("button");
    expect(names.map((one) => one.textContent)).toEqual(LABELS);
    expect(await pressed()).toEqual(["振る舞いの変更"]);
    expect(await text()).toContain("上の段は、下の段の確認内容をすべて含みます");
    expect(await text()).toMatch(/最後に変えた: .*boss/u);
  });

  it.each([
    ["高危険度のみ", "high-risk"],
    ["不可逆のみ", "irreversible"],
  ])("「%s」は、3 つの確かめに全部印を付けるまで送れない", async (name, target) => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer())
      .on(`PUT ${PATH}`, { changed: true, target });
    await openAt("/settings");
    await userEvent.click(await button(name));
    const dialog = await screen.findByRole("alertdialog");
    for (const word of ["Claude Console", "usage credits", "ほかの有料のサービス"]) {
      expect(dialog.textContent).toContain(word);
    }
    const send = within(dialog).getByRole<HTMLButtonElement>("button", {
      name: `「${name}」にする`,
    });
    const checks = within(dialog).getAllByRole("checkbox");
    expect(checks).toHaveLength(3);
    for (const check of checks) {
      expect(send.disabled).toBe(true);
      await userEvent.click(check);
    }
    await userEvent.click(checks[0]!);
    expect(send.disabled, "印を外した").toBe(true);
    expect(fake.sent).toEqual([]);

    await userEvent.click(checks[0]!);
    fake.on(`GET ${PATH}`, answer({ value: target, target }));
    await userEvent.click(send);
    await waitFor(async () => expect(await pressed()).toEqual([name]));
    expect(fake.sent).toMatchObject([
      {
        body: {
          repository: "Acme/app",
          target,
          shown: "behavior",
          limits_checked: true,
          per_day: 20,
          shown_per_day: null,
        },
      },
    ]);
  });

  it.each([
    { from: "irreversible", name: "高危険度のみ", target: "high-risk" },
    { from: "high-risk", name: "すべて", target: "all" },
  ])("$from から「$name」へは、確かめずにすぐ戻す", async ({ from, name, target }) => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer({ value: from, target: from }))
      .on(`PUT ${PATH}`, { changed: true, target });
    await openAt("/settings");
    await userEvent.click(await button(name));
    await waitFor(() =>
      expect(fake.sent).toMatchObject([
        { body: { target, shown: from, limits_checked: false, per_day: null } },
      ]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("縦に並べた段を、上下の矢印キーで移れる", async () => {
    adminApi().on(`GET ${PATH}`, answer());
    await openAt("/settings");
    (await button("振る舞いの変更")).focus();
    await userEvent.keyboard("{ArrowDown}");
    await waitFor(async () => expect(document.activeElement).toBe(await button("高危険度のみ")));
    await userEvent.keyboard("{ArrowUp}");
    await waitFor(async () => expect(document.activeElement).toBe(await button("振る舞いの変更")));
  });

  it("確かめている間に今の値が変わっても、確かめを開いたときの値を送る", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer())
      .on(`PUT ${PATH}`, { error: "読み直してください" }, 409);
    await openAt("/settings");
    await userEvent.click(await button("不可逆のみ"));
    await screen.findByRole("alertdialog");
    fake.on(
      `GET ${PATH}`,
      answer({ value: "all", target: "all", changed_by: "other", changed_at: AT }),
    );
    // 読んだばかりの値は読み直さないので、時計を進めてから画面に戻る
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await waitFor(() => expect(document.body.textContent).toMatch(/最後に変えた: .*other/u));
    await confirm("不可逆のみ");
    await waitFor(() => expect(fake.sent).toMatchObject([{ body: { shown: "behavior" } }]));
  });

  it("書けなければ、理由を出し、今の段のままにする", async () => {
    adminApi().on(`GET ${PATH}`, answer()).on(`PUT ${PATH}`, { error: "読み直してください" }, 409);
    await openAt("/settings");
    await userEvent.click(await button("不可逆のみ"));
    await confirm("不可逆のみ");
    expect(await screen.findByText("読み直してください")).toBeTruthy();
    expect(await pressed()).toEqual(["振る舞いの変更"]);
  });
});

describe("1 日に自動で始める数の上限", () => {
  const HIGH = { value: "high-risk", target: "high-risk" };
  const open = async (name: string, row: Record<string, unknown>) => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer(row))
      .on(`PUT ${PATH}`, { changed: true, target: "high-risk" });
    await openAt("/settings");
    const opener = await button(name);
    const before = await text();
    await userEvent.click(opener);
    const dialog = await screen.findByRole("alertdialog");
    const input = within(dialog).getByRole<HTMLInputElement>("spinbutton");
    const send = (label: string) =>
      within(dialog).getByRole<HTMLButtonElement>("button", { name: label });
    return { fake, before, dialog, input, send };
  };
  const type = async (input: HTMLInputElement, words: string) => {
    await userEvent.clear(input);
    if (words !== "") await userEvent.type(input, words);
  };

  it("上限が無い間は「標準」のままと出し、段を変えずに上限だけを入れられる", async () => {
    const { fake, before, dialog, input, send } = await open("1 日の上限を入れる", HIGH);
    expect(before).toContain("自動の開始は「標準」のままです");
    expect(input.value).toBe("20");
    for (const words of ["聞かずに進むもの", "変わらず人を待つもの", "増えるもの", "止め方"]) {
      expect(dialog.textContent).toContain(words);
    }
    for (const check of within(dialog).getAllByRole("checkbox")) await userEvent.click(check);
    for (const bad of ["", "0", "1.5", "-1"]) {
      await type(input, bad);
      expect(send("この上限にする").disabled, bad).toBe(true);
    }
    await type(input, "7");
    fake.on(`GET ${PATH}`, answer({ ...HIGH, per_day: 7, auto_start: "wide" }));
    await userEvent.click(send("この上限にする"));
    await waitFor(async () => expect(await text()).toContain("聞かずに始めます（1 日 7 件まで）"));
    expect(fake.sent).toMatchObject([
      {
        body: {
          target: "high-risk",
          shown: "high-risk",
          limits_checked: true,
          per_day: 7,
          shown_per_day: null,
        },
      },
    ]);
  });

  it("減らすのは確かめずに送れ、増やすには確かめが要る", async () => {
    const wide = { ...HIGH, per_day: 5, auto_start: "wide" };
    const { fake, dialog, input, send } = await open("1 日の上限を変える", wide);
    expect(input.value).toBe("5");
    await type(input, "6");
    expect(within(dialog).getAllByRole("checkbox")).toHaveLength(3);
    expect(send("この上限にする").disabled).toBe(true);
    await type(input, "4");
    expect(within(dialog).queryAllByRole("checkbox")).toEqual([]);
    await userEvent.click(send("この上限にする"));
    await waitFor(() =>
      expect(fake.sent).toMatchObject([
        { body: { per_day: 4, shown_per_day: 5, limits_checked: false } },
      ]),
    );
  });

  it("前に入れた上限を、段を選ぶときの初めの値にする", async () => {
    const { input } = await open("不可逆のみ", { per_day: 8 });
    expect(input.value).toBe("8");
  });

  it("前の値では、選び直すと変わることを書く。読めないときは、どちらとも言い切らない", async () => {
    const fake = adminApi().on(`GET ${PATH}`, answer(HOTL));
    await openAt("/settings");
    await button("高危険度のみ");
    expect(await text()).toContain("「高危険度のみ」を選び直して 1 日の上限を入れると");
    expect(within(await section()).queryByRole("button", { name: /1 日の上限/u })).toBeNull();
    cleanup();

    fake.on(`GET ${PATH}`, answer({ ...HIGH, unread: true }));
    await openAt("/settings");
    await button("高危険度のみ");
    expect(await text()).toContain("今の設定を読めない");
    expect(await text()).not.toContain("「標準」のまま");
    expect(await text()).not.toContain("聞かずに始めます");
  });
});

describe("前の値と、読めない値", () => {
  it("上限を確かめていない自律型は「高危険度のみ」に出し、費用が増える PR が待つことを書き、同じ段を選び直せる", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer(HOTL))
      .on(`PUT ${PATH}`, { changed: true, target: "high-risk" });
    await openAt("/settings");
    await button("高危険度のみ");
    expect(await pressed()).toEqual(["高危険度のみ"]);
    expect(await text()).toContain("今も人を待ちます");
    fake.on(`GET ${PATH}`, answer({ value: "high-risk", target: "high-risk" }));
    await userEvent.click(await button("高危険度のみ"));
    await confirm("高危険度のみ");
    await waitFor(async () => expect(await text()).not.toContain("今も人を待ちます"));
    expect(fake.sent).toMatchObject([{ body: { target: "high-risk", shown: "hotl" } }]);

    await userEvent.click(await button("高危険度のみ"));
    expect(screen.queryByRole("alertdialog"), "新しい値なら何もしない").toBeNull();
    expect(fake.sent).toHaveLength(1);
  });

  it("費用を任せていた自律型には、待つとは書かない", async () => {
    adminApi().on(`GET ${PATH}`, answer({ ...HOTL, costs_wait: false }));
    await openAt("/settings");
    await button("高危険度のみ");
    expect(await pressed()).toEqual(["高危険度のみ"]);
    expect(await text()).not.toContain("今も人を待ちます");
  });

  it("読めない値では、どの段かを言い切らず、選び直せる", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer({ value: "hootl", target: null, unread: true }))
      .on(`PUT ${PATH}`, { changed: true, target: "all" });
    await openAt("/settings");
    await button("すべて");
    expect(await pressed()).toEqual([]);
    expect(await text()).toContain("どの段で動いているかは分かりません");
    expect(await text()).not.toContain("まだ選んでいません");
    await userEvent.click(await button("すべて"));
    await waitFor(() => expect(fake.sent).toMatchObject([{ body: { shown: "hootl" } }]));
  });

  it("まだ選んでいなければ、そう出す。管理しない人は変えられない", async () => {
    adminApi().on(`GET ${PATH}`, answer({ admin: false, value: null, target: null }));
    await openAt("/settings");
    const all = await button("すべて");
    expect(all.disabled || all.getAttribute("aria-disabled") === "true").toBe(true);
    expect(await text()).toContain("まだ選んでいません");
    expect(await text()).toContain("Admin の権限を持つ人だけ");
  });
});
