/**
 * 「動かし方と枠」の画面の、Trunk 向けの機能（console/src/components/trunk-features.tsx）
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const PATH = "/api/accounts/acme/trunk";
const AT = 1_800_000_000_000;

const answer = (on: boolean, over: Record<string, boolean> = {}, row = {}, admin = true) => ({
  repositories: [
    {
      repository: "Acme/app",
      admin,
      features: { queue: true, "merge-protection": on, "auto-merge": false, ...over },
      other_queue: null,
      changed_by: null,
      changed_at: null,
      ...row,
    },
  ],
});
const section = () => screen.findByRole("region", { name: "Trunk 向けの機能" });
const named = async (name: string) => within(await section()).findByRole("switch", { name });
const protection = () => named("Trunk Merge Protection");
const disabled = async (name: string) => (await named(name)).getAttribute("aria-disabled");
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
    await openAt("/settings");
    expect(await checked()).toBe("false");
    expect((await section()).textContent).not.toContain("要りません");
    await userEvent.click(await protection());
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("マージの条件は変わりません");
    await userEvent.click(within(dialog).getByRole("button", { name: "やめる" }));
    expect(fake.sent).toEqual([]);

    await userEvent.click(await protection());
    fake.on(`GET ${PATH}`, answer(true, {}, { changed_by: "boss", changed_at: AT }));
    await userEvent.click(await screen.findByRole("button", { name: "入れる" }));
    await waitFor(async () => expect(await checked()).toBe("true"));
    expect(fake.sent).toMatchObject([
      {
        path: PATH,
        body: { repository: "Acme/app", feature: "merge-protection", on: true },
      },
    ]);
    expect(await screen.findByText(/最後に変えた: .*boss/u)).toBeTruthy();
  });

  it("切るときは、必須チェックから先に外すことを出す。断られたら、理由を出して元の姿のままにする", async () => {
    adminApi()
      .on(`GET ${PATH}`, answer(true))
      .on(`PUT ${PATH}`, { error: "読み直してください" }, 409);
    await openAt("/settings");
    await userEvent.click(await protection());
    expect((await screen.findByRole("alertdialog")).textContent).toContain("先に必須から外して");
    await userEvent.click(screen.getByRole("button", { name: "切る" }));
    expect(await screen.findByText("読み直してください")).toBeTruthy();
    expect(await checked()).toBe("true");
  });

  it("Mergify を使うリポジトリでは要らないと出し、管理しない人は変えられない", async () => {
    adminApi().on(`GET ${PATH}`, answer(false, { queue: false }, {}, false));
    await openAt("/settings");
    await waitFor(async () => expect((await section()).textContent).toContain("要りません"));
    expect((await section()).textContent).toContain("Admin の権限を持つ人だけ");
    expect((await section()).textContent, "見本の台は shadow").toContain("チェックは付かず");
    expect((await protection()).getAttribute("aria-disabled")).toBe("true");
  });

  it("Trunk Auto Merge は、入れられない間は理由を出して選べない。入れるときは確かめ、切るのはすぐ送る", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer(true, { queue: false }))
      .on(`PUT ${PATH}`, { changed: true });
    await openAt("/settings");
    expect(await disabled("Trunk Auto Merge")).toBe("true");
    expect((await section()).textContent).toContain(
      "「マージの列に Trunk を使う」を入れると使えます",
    );

    fake.on(`GET ${PATH}`, answer(true));
    await userEvent.click(await named("マージの列に Trunk を使う"));
    await userEvent.click(await screen.findByRole("button", { name: "入れる" }));
    await waitFor(async () => expect(await disabled("Trunk Auto Merge")).not.toBe("true"));

    fake.on(`GET ${PATH}`, answer(true, { "auto-merge": true }));
    await userEvent.click(await named("Trunk Auto Merge"));
    expect((await screen.findByRole("alertdialog")).textContent).toContain("マージされるように");
    await userEvent.click(screen.getByRole("button", { name: "入れる" }));
    await waitFor(async () =>
      expect((await named("Trunk Auto Merge")).getAttribute("aria-checked")).toBe("true"),
    );
    await userEvent.click(await named("Trunk Auto Merge"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() =>
      expect(fake.sent.map(({ body }) => body)).toMatchObject([
        { feature: "queue", on: true },
        { feature: "auto-merge", on: true },
        { feature: "auto-merge", on: false },
      ]),
    );
  });

  it("Trunk Merge Protection を切ると、Trunk Auto Merge も切になることを出し、読み直す前から切に見せる", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer(true, { "auto-merge": true }))
      .on(`PUT ${PATH}`, { changed: true });
    await openAt("/settings");
    await userEvent.click(await protection());
    expect((await screen.findByRole("alertdialog")).textContent).toContain(
      "Trunk Auto Merge も切になり",
    );
    fake.on(`GET ${PATH}`, { error: "読めません" }, 500);
    await userEvent.click(screen.getByRole("button", { name: "切る" }));
    await waitFor(async () =>
      expect((await named("Trunk Auto Merge")).getAttribute("aria-checked")).toBe("false"),
    );
  });

  it("Mergify でも Trunk でもない列のリポジトリでは、その列の名前を出し、列は変えられない", async () => {
    adminApi().on(`GET ${PATH}`, answer(false, { queue: false }, { other_queue: "My Queue" }));
    await openAt("/settings");
    expect(await disabled("マージの列に Trunk を使う")).toBe("true");
    const { textContent: text } = await section();
    expect(text).toContain("列のチェック「My Queue」");
    expect(text).not.toContain("要りません");
  });

  it("動かなくなった Trunk Auto Merge は、理由を出し、切ることだけできる", async () => {
    adminApi().on(`GET ${PATH}`, answer(false, { "auto-merge": true }));
    await openAt("/settings");
    expect(await disabled("Trunk Auto Merge")).not.toBe("true");
    expect((await section()).textContent).toContain("Trunk Merge Protection を入れると使えます");
  });
});
