/**
 * 「リポジトリ」の画面の、Trunk 向けの機能（console/src/components/trunk-features.tsx）
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const PATH = "/api/accounts/acme/trunk";
const AT = 1_800_000_000_000;

const answer = (on: boolean, row: Record<string, unknown> = {}, admin = true) => ({
  admin,
  repositories: [
    {
      repository: "Acme/app",
      features: { "merge-protection": on },
      mergify: false,
      changed_by: null,
      changed_at: null,
      ...row,
    },
  ],
});
const section = () => screen.findByRole("region", { name: "Trunk 向けの機能" });
const protection = async () =>
  within(await section()).findByRole("switch", { name: "Trunk Merge Protection" });
const checked = async () => (await protection()).getAttribute("aria-checked");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Trunk 向けの機能", () => {
  it("入れるときは、何が起きるかを確かめてから送り、変えた人を出す", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer(false))
      .on(`PUT ${PATH}`, { changed: true, on: true });
    await openAt("/");
    expect(await checked()).toBe("false");
    expect((await section()).textContent).not.toContain("Mergify です");
    await userEvent.click(await protection());
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("マージの条件は変わりません");
    await userEvent.click(within(dialog).getByRole("button", { name: "やめる" }));
    expect(fake.sent).toEqual([]);

    await userEvent.click(await protection());
    fake.on(`GET ${PATH}`, answer(true, { changed_by: "boss", changed_at: AT }));
    await userEvent.click(await screen.findByRole("button", { name: "入れる" }));
    await waitFor(async () => expect(await checked()).toBe("true"));
    expect(fake.sent).toMatchObject([
      {
        path: PATH,
        body: { repository: "Acme/app", feature: "merge-protection", on: true, shown: false },
      },
    ]);
    expect(await screen.findByText(/最後に変えた: .*boss/u)).toBeTruthy();
  });

  it("切るときは、必須チェックから先に外すことを出す。断られたら、理由を出して元の姿のままにする", async () => {
    adminApi()
      .on(`GET ${PATH}`, answer(true))
      .on(`PUT ${PATH}`, { error: "読み直してください" }, 409);
    await openAt("/");
    await userEvent.click(await protection());
    expect((await screen.findByRole("alertdialog")).textContent).toContain("先に必須から外して");
    await userEvent.click(screen.getByRole("button", { name: "切る" }));
    expect(await screen.findByText("読み直してください")).toBeTruthy();
    expect(await checked()).toBe("true");
  });

  it("Mergify を使うリポジトリでは要らないと出し、管理しない人は変えられない", async () => {
    adminApi().on(`GET ${PATH}`, answer(false, { mergify: true }, false));
    await openAt("/");
    await waitFor(async () => expect((await section()).textContent).toContain("要りません"));
    expect((await section()).textContent).toContain("管理する人だけ");
    expect((await protection()).getAttribute("aria-disabled")).toBe("true");
  });
});
