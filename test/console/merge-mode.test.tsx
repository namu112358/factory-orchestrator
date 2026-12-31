/**
 * 「動かし方と枠」の画面の Merge Mode（console/src/components/merge-mode-choice.tsx）
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, type FakeApi, openAt } from "./support.tsx";

const PATH = "/api/accounts/acme/merge";
const COSTS = "/api/accounts/acme/costs";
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
const costsAnswer = (on: boolean, row: Record<string, unknown> = {}) => ({
  repositories: [
    { repository: "Acme/app", admin: true, on, changed_by: null, changed_at: null, ...row },
  ],
});

/** 書いた値を覚え、読み直しに返す API */
function savingApi(start: { mode: "hitl" | "hotl" | null; on: boolean }) {
  const saved = { ...start };
  const fake = adminApi();
  const lastSent = () => fake.sent.at(-1)?.body as { merge_mode: "hitl" | "hotl"; on: boolean };
  fake.answers.set(`GET ${PATH}`, () => ({ body: answer({ merge_mode: saved.mode }) }));
  fake.answers.set(`GET ${COSTS}`, () => ({ body: costsAnswer(saved.on) }));
  fake.answers.set(`PUT ${PATH}`, () => {
    saved.mode = lastSent().merge_mode;
    return { body: { changed: true } };
  });
  fake.answers.set(`PUT ${COSTS}`, () => {
    saved.on = lastSent().on;
    return { body: { changed: true } };
  });
  return { fake, saved };
}

/** 送った順の、道と値 */
const writes = (fake: FakeApi) =>
  fake.sent.map(({ path, body }) => {
    const { merge_mode: mode, on } = body as { merge_mode?: string; on?: boolean };
    return `${path.split("/").at(-1)} ${mode ?? on}`;
  });

const section = () => screen.findByRole("region", { name: "Merge Mode" });
const button = async (name: string) =>
  within(await section()).findByRole<HTMLButtonElement>("button", { name });
const disabled = async (name: string) => {
  const found = await button(name);
  return found.disabled || found.getAttribute("aria-disabled") === "true";
};
const pressed = async (name: string) => (await button(name)).getAttribute("aria-pressed");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Merge Mode", () => {
  it("自律型にするときは、人が見ないままマージされるものを確かめてから送り、変えた人を出す", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer())
      .on(`GET ${COSTS}`, costsAnswer(false))
      .on(`PUT ${COSTS}`, { changed: false, on: false })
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
      { path: COSTS, body: { repository: "Acme/app", on: false } },
      { path: PATH, body: { repository: "Acme/app", merge_mode: "hotl", shown: "hitl" } },
    ]);
    expect(await screen.findByText(/最後に変えた: .*boss/u)).toBeTruthy();
  });

  it("慎重型には、確かめずにすぐ戻す。断られたら理由を出す", async () => {
    const fake = adminApi()
      .on(`GET ${PATH}`, answer({ merge_mode: "hotl" }))
      .on(`GET ${COSTS}`, costsAnswer(false))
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
    expect(await disabled("自律型（HOTL）")).toBe(true);
  });
});

const CAPPED = "自律型（費用は任せる）";

/** 確かめの画面を、確かめ終えて送る */
async function confirmCapped() {
  const dialog = await screen.findByRole("alertdialog");
  for (const check of within(dialog).getAllByRole("checkbox")) await userEvent.click(check);
  await userEvent.click(within(dialog).getByRole("button", { name: "費用は任せる" }));
}
/** 確かめずにすぐ送るので、画面は出ない */
const noConfirm = () => expect(screen.queryByRole("alertdialog")).toBeNull();
const confirmHotl = async () =>
  userEvent.click(await screen.findByRole("button", { name: "自律型にする" }));

describe("費用が増える PR を待たせない型", () => {
  it.each([
    {
      from: { mode: "hotl", on: true },
      name: "慎重型（HITL）",
      confirm: noConfirm,
      to: { mode: "hitl", on: true },
      sent: ["merge hitl"],
    },
    {
      from: { mode: "hitl", on: true },
      name: "自律型（HOTL）",
      confirm: confirmHotl,
      to: { mode: "hotl", on: false },
      sent: ["costs false", "merge hotl"],
    },
    {
      from: { mode: "hotl", on: true },
      name: "自律型（HOTL）",
      confirm: noConfirm,
      to: { mode: "hotl", on: false },
      sent: ["costs false", "merge hotl"],
    },
    {
      from: { mode: "hitl", on: false },
      name: CAPPED,
      confirm: confirmCapped,
      to: { mode: "hotl", on: true },
      sent: ["costs true", "merge hotl"],
    },
    {
      from: { mode: "hotl", on: false },
      name: CAPPED,
      confirm: confirmCapped,
      to: { mode: "hotl", on: true },
      sent: ["costs true", "merge hotl"],
    },
  ] as const)(
    "$from.mode（印 $from.on）から「$name」を選ぶと、$sent の順に書き、読み直しても同じ型が選ばれている",
    async (one) => {
      const { fake, saved } = savingApi(one.from);
      await openAt("/settings");
      await waitFor(async () => expect(await disabled(CAPPED)).toBe(false));
      await userEvent.click(await button(one.name));
      await one.confirm();
      await waitFor(async () => expect(await pressed(one.name)).toBe("true"));
      expect(writes(fake)).toEqual(one.sent);
      expect(saved).toEqual(one.to);

      cleanup();
      await openAt("/settings");
      await waitFor(async () => expect(await pressed(one.name)).toBe("true"));
    },
  );

  it("3 つの確かめに全部印を付けるまで、送れない", async () => {
    const { fake } = savingApi({ mode: "hotl", on: false });
    await openAt("/settings");
    await waitFor(async () => expect(await disabled(CAPPED)).toBe(false));
    await userEvent.click(await button(CAPPED));
    const dialog = await screen.findByRole("alertdialog");
    for (const word of ["Claude Console", "usage credits", "ほかの有料のサービス"]) {
      expect(dialog.textContent).toContain(word);
    }
    const checks = within(dialog).getAllByRole("checkbox");
    expect(checks).toHaveLength(3);
    const send = within(dialog).getByRole<HTMLButtonElement>("button", { name: "費用は任せる" });
    for (const check of checks) {
      expect(send.disabled).toBe(true);
      await userEvent.click(check);
    }
    expect(send.disabled).toBe(false);
    await userEvent.click(checks[0]!);
    expect(send.disabled).toBe(true);
    expect(fake.sent).toEqual([]);
  });

  it.each([
    { name: "自律型（HOTL）", confirm: confirmHotl, from: true, on: false },
    { name: CAPPED, confirm: confirmCapped, from: false, on: true },
  ])(
    "慎重型から「$name」にする 2 つめの書き込みが失敗したら、慎重型のままで、失敗を出す",
    async ({ name, confirm, from, on }) => {
      const { fake, saved } = savingApi({ mode: "hitl", on: from });
      fake.on(`PUT ${PATH}`, { error: "型を書けませんでした" }, 503);
      await openAt("/settings");
      await waitFor(async () => expect(await disabled(CAPPED)).toBe(false));
      await userEvent.click(await button(name));
      await confirm();
      expect(await screen.findByText("型を書けませんでした")).toBeTruthy();
      expect(await pressed("慎重型（HITL）")).toBe("true");
      expect(saved).toEqual({ mode: "hitl", on });
    },
  );

  it("印を書けなければ、型を変える要求は送らない", async () => {
    const { fake } = savingApi({ mode: "hitl", on: true });
    fake.on(`PUT ${COSTS}`, { error: "印を書けませんでした" }, 503);
    await openAt("/settings");
    await userEvent.click(await button("自律型（HOTL）"));
    await confirmHotl();
    expect(await screen.findByText("印を書けませんでした")).toBeTruthy();
    expect(writes(fake)).toEqual(["costs false"]);
    expect(await pressed("慎重型（HITL）")).toBe("true");
  });

  it("印を読めなければ、「費用は任せる」だけを選べなくし、どちらの自律型かを決めつけず、慎重型には戻せる", async () => {
    const { fake } = savingApi({ mode: "hotl", on: true });
    fake.on(`GET ${COSTS}`, { error: "表がありません" }, 503);
    await openAt("/settings");
    await screen.findByText(
      /費用が増える PR を待たせているかは分かりません/u,
      {},
      { timeout: 10_000 },
    );
    expect((await section()).textContent).toContain("設定を切れずに失敗することがあります");
    expect(await disabled(CAPPED)).toBe(true);
    expect(await disabled("自律型（HOTL）")).toBe(false);
    expect(await pressed("自律型（HOTL）")).toBe("false");
    await userEvent.click(await button("慎重型（HITL）"));
    await waitFor(async () => expect(await pressed("慎重型（HITL）")).toBe("true"));
    expect(writes(fake)).toEqual(["merge hitl"]);
  }, 15_000);

  it("最後に変えた人は、2 つの記録の新しいほうを出す", async () => {
    adminApi()
      .on(`GET ${PATH}`, answer({ merge_mode: "hotl", changed_by: "boss", changed_at: AT }))
      .on(`GET ${COSTS}`, costsAnswer(true, { changed_by: "payer", changed_at: AT + 1 }));
    await openAt("/settings");
    expect(await screen.findByText(/最後に変えた: .*payer/u)).toBeTruthy();
  });
});
