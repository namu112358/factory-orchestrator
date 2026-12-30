/**
 * 「動かし方と枠」の画面の Merge Mode（console/src/components/merge-mode-choice.tsx）
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const PATH = "/api/accounts/acme/merge";
const AT = 1_800_000_000_000;

const answer = (row: Record<string, unknown> = {}, admin = true) => ({
  repositories: [
    {
      repository: "Acme/app",
      admin,
      merge_mode: "hitl",
      changed_by: null,
      changed_at: null,
      ...row,
    },
  ],
});
const section = () => screen.findByRole("region", { name: "Merge Mode" });
const button = async (name: string) =>
  within(await section()).findByRole<HTMLButtonElement>("button", { name });
const pressed = async (name: string) => (await button(name)).getAttribute("aria-pressed");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Merge Mode", () => {
  it("自律型にするときは、人が見ないままマージされるものを確かめてから送り、変えた人を出す", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer())
      .on(`PUT ${PATH}`, { changed: true, merge_mode: "hotl" });
    await openAt("/settings");
    expect(await pressed("慎重型（HITL）")).toBe("true");
    await userEvent.click(await button("自律型（HOTL）"));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("人が見ないままマージされる");
    await userEvent.click(within(dialog).getByRole("button", { name: "やめる" }));
    expect(fake.sent).toEqual([]);

    await userEvent.click(await button("自律型（HOTL）"));
    fake.on(`GET ${PATH}`, answer({ merge_mode: "hotl", changed_by: "boss", changed_at: AT }));
    await userEvent.click(await screen.findByRole("button", { name: "自律型にする" }));
    await waitFor(async () => expect(await pressed("自律型（HOTL）")).toBe("true"));
    expect(fake.sent).toMatchObject([
      { path: PATH, body: { repository: "Acme/app", merge_mode: "hotl", shown: "hitl" } },
    ]);
    expect(await screen.findByText(/最後に変えた: .*boss/u)).toBeTruthy();
  });

  it("慎重型には、確かめずにすぐ戻す。断られたら理由を出す", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer({ merge_mode: "hotl" }))
      .on(`PUT ${PATH}`, { error: "読み直してください" }, 409);
    await openAt("/settings");
    await userEvent.click(await button("慎重型（HITL）"));
    expect(await screen.findByText("読み直してください")).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(fake.sent).toMatchObject([{ body: { merge_mode: "hitl", shown: "hotl" } }]);
    expect(await pressed("自律型（HOTL）")).toBe("true");
  });

  it("まだ選んでいなければ、慎重型として動くと出す。管理しない人は変えられない", async () => {
    adminApi().on(`GET ${PATH}`, answer({ merge_mode: null }, false));
    await openAt("/settings");
    await waitFor(async () =>
      expect((await section()).textContent).toContain("選ぶまで、慎重型として動きます"),
    );
    expect((await section()).textContent).toContain("Admin の権限を持つ人だけ");
    const choice = await button("自律型（HOTL）");
    expect(choice.disabled || choice.getAttribute("aria-disabled") === "true").toBe(true);
  });
});
