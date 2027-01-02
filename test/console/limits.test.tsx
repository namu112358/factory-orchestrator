/**
 * 「動かし方と枠」の画面の、同時に進める Issue の数（console/src/components/limit-list.tsx）
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const LIMITS = "/api/accounts/acme/limits";
const STATUS = "/api/accounts/acme/status";

const limitsAnswer = (over: Record<string, unknown> = {}, row: Record<string, unknown> = {}) => ({
  total: null,
  total_known: true,
  repositories: [
    {
      repository: "Acme/app",
      admin: true,
      limits: { implement: 3, "refine-scope": 2, "refine-priority": 1 },
      changed_by: null,
      changed_at: null,
      ...row,
    },
  ],
  ...over,
});
const running = (issue: number, slot: string | null, owner: string | null = "dev-a") => ({
  issue,
  title: `題 ${issue}`,
  pr: null,
  since: null,
  place: "running",
  state: "実装中",
  reasons: [],
  todo: null,
  people: [],
  slot,
  owner,
  retry_at: null,
  waits_slot: null,
  hold: null,
  overlap_with: [],
});
const statusAnswer = (issues: unknown[], read_at: number | null = 1_800_000_000_000) => ({
  repositories: [
    {
      repository: "Acme/app",
      mode: "live",
      read_at,
      last_fired_at: null,
      stopped_until: null,
      list_unread: false,
      issues,
    },
  ],
});
const api = () =>
  adminApi().on(`GET ${LIMITS}`, limitsAnswer()).on(`GET ${STATUS}`, statusAnswer([]));

const section = () => screen.findByRole("region", { name: "同時に進める Issue の数" });
const choice = () => screen.findByRole<HTMLSelectElement>("combobox", { name: "実装の上限" });

const OWN = "/api/accounts/acme/own-limits";
const ownAnswer = (implement: number | null, registered = true) => ({
  registered,
  repositories: [
    {
      repository: "Acme/app",
      limits: { implement, "refine-scope": null, "refine-priority": null },
    },
  ],
});
const ownChoice = () =>
  screen.findByRole<HTMLSelectElement>("combobox", { name: "実装の自分の上限" });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("同時に進める Issue の数", () => {
  it("仕事ごとに、今の件数と上限を並べる。2 人以上なら人ごとの内訳を添える", async () => {
    api()
      .on(`GET ${LIMITS}`, limitsAnswer({ total: 4 }))
      .on(
        `GET ${STATUS}`,
        statusAnswer([
          running(1, "implement"),
          running(2, "implement", "dev-b"),
          running(3, "refine-scope"),
          running(4, null),
        ]),
      );
    await openAt("/settings");
    const list = await section();
    expect(await within(list).findByText("今 2 件（dev-a 1・dev-b 1）")).toBeTruthy();
    expect(within(list).getByText("今 1 件")).toBeTruthy();
    expect(within(list).getByText("今 0 件")).toBeTruthy();
    expect((await choice()).value).toBe("3");
    expect(list.textContent).toContain("全員を合わせて 4 件まで");
  });

  it("増やすときは、使用量と費用が増えることを確かめてから送る。やめれば元のまま", async () => {
    const fake = api().on(`PUT ${LIMITS}`, { changed: true, limit: 5 });
    await openAt("/settings");
    await userEvent.selectOptions(await choice(), "5");
    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByText(
        "Acme/app で、自分の数を選んでいない人は、1 人につき 5 件まで AI が同時に動きます（今は 3 件まで）。同時に動く数が増えると、Claude の使用量と費用が早く増え、使用量の上限に早く届くことがあります。",
      ),
    ).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "やめる" }));
    expect(fake.sent).toEqual([]);
    expect((await choice()).value).toBe("3");

    await userEvent.selectOptions(await choice(), "5");
    const after = { limits: { implement: 5, "refine-scope": 2, "refine-priority": 1 } };
    const by = { changed_by: "boss", changed_at: 1_800_000_000_000 };
    fake.on(`GET ${LIMITS}`, limitsAnswer({}, { ...after, ...by }));
    await userEvent.click(await screen.findByRole("button", { name: "5 件にする" }));
    await waitFor(async () => expect((await choice()).value).toBe("5"));
    expect(fake.sent).toMatchObject([
      { path: LIMITS, body: { repository: "Acme/app", kind: "implement", limit: 5, shown: 3 } },
    ]);
    expect(await screen.findByText(/最後に変えた: .*boss/u)).toBeTruthy();
  });

  it("減らすときは、確かめずにすぐ送る。断られたら、理由を出して元の数に戻す", async () => {
    const fake = api().on(`PUT ${LIMITS}`, { error: "ほかの人が設定を変えました" }, 409);
    await openAt("/settings");
    await userEvent.selectOptions(await choice(), "1");
    expect(await screen.findByText("ほかの人が設定を変えました")).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(fake.sent).toMatchObject([{ body: { limit: 1 } }]);
    expect((await choice()).value).toBe("3");
  });

  it("選べるのは 1 から 10 件まで", async () => {
    api();
    await openAt("/settings");
    expect([...(await choice()).options].map((o) => o.value)).toEqual([..."123456789", "10"]);
  });

  it("今の数が分からないときは、不明と出し、選ぶと確かめる。10 より多い今の数も、そのまま出す", async () => {
    const limits = { implement: null, "refine-scope": 15, "refine-priority": 1 };
    api()
      .on(`GET ${LIMITS}`, limitsAnswer({}, { limits }))
      .on(`GET ${STATUS}`, statusAnswer([], null));
    await openAt("/settings");
    const select = await choice();
    expect(select.selectedOptions[0]?.textContent).toBe("不明");
    expect(screen.getByRole("option", { name: "15 件" })).toBeTruthy();
    expect(await screen.findAllByText("今の件数は、まだ分かりません")).toHaveLength(3);
    await userEvent.selectOptions(select, "2");
    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByText(
        "Acme/app で、自分の数を選んでいない人は、1 人につき 2 件まで AI が同時に動きます（今の数は不明）。同時に動く数が増えると、Claude の使用量と費用が早く増え、使用量の上限に早く届くことがあります。",
      ),
    ).toBeTruthy();
  });

  it("管理しない人には、今の件数と上限だけを出す。数を読めなくても、起動用 API と動かし方は使える", async () => {
    const fake = api().on(`GET ${LIMITS}`, limitsAnswer({}, { admin: false }));
    await openAt("/settings");
    expect(await screen.findByText("既定 3 件")).toBeTruthy();
    expect(within(await section()).queryByRole("combobox")).toBeNull();
    cleanup();
    fake.on(`GET ${LIMITS}`, { error: "マイグレーションがまだです" }, 503);
    await openAt("/settings");
    expect(await screen.findByText("マイグレーションがまだです")).toBeTruthy();
    expect(screen.getByRole("button", { name: "stop" })).toBeTruthy();
  });
});

describe("自分の上限", () => {
  it("管理しない人も選べる。増えるときだけ確かめてから送る", async () => {
    const fake = api()
      .on(`GET ${LIMITS}`, limitsAnswer({}, { admin: false }))
      .on(`GET ${OWN}`, ownAnswer(null))
      .on(`PUT ${OWN}`, { changed: true, limit: 5 });
    await openAt("/settings");
    expect((await ownChoice()).selectedOptions[0]?.textContent).toBe("既定と同じ（3 件）");
    await userEvent.selectOptions(await ownChoice(), "5");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(
      "あなたの Issue を 5 件まで AI が同時に進めます（今は 3 件）",
    );
    expect(fake.sent).toEqual([]);
    fake.on(`GET ${OWN}`, ownAnswer(5));
    await userEvent.click(within(dialog).getByRole("button", { name: "5 件にする" }));
    await waitFor(async () => expect((await ownChoice()).value).toBe("5"));

    await userEvent.selectOptions(await ownChoice(), "既定と同じ（3 件）");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() =>
      expect(fake.sent).toMatchObject([
        {
          path: OWN,
          body: {
            repository: "Acme/app",
            kind: "implement",
            limit: 5,
            shown: { own: null, shared: 3 },
          },
        },
        {
          path: OWN,
          body: {
            repository: "Acme/app",
            kind: "implement",
            limit: null,
            shown: { own: 5, shared: 3 },
          },
        },
      ]),
    );
  });

  it("既定に戻すと増えるときも確かめる", async () => {
    const fake = api().on(`GET ${OWN}`, ownAnswer(1));
    await openAt("/settings");
    await userEvent.selectOptions(await ownChoice(), "");
    expect(await screen.findByRole("button", { name: "3 件にする" })).toBeTruthy();
    expect(fake.sent).toEqual([]);
  });

  it("自分の起動用 API が無い人は、既定までしか選べず、理由が出る", async () => {
    api().on(`GET ${OWN}`, ownAnswer(null, false));
    await openAt("/settings");
    const options = [...(await ownChoice()).options].map((o) => o.value);
    expect(options).toEqual(["", "1", "2", "3"]);
    expect(await screen.findByText(/既定より多くするには、自分の起動用 API を登録/u)).toBeTruthy();
  });

  it("既定がまだ分からなくても、前に選んだ数は出す", async () => {
    const limits = { implement: null, "refine-scope": 2, "refine-priority": 1 };
    api().on(`GET ${LIMITS}`, limitsAnswer({}, { limits })).on(`GET ${OWN}`, ownAnswer(4, false));
    await openAt("/settings");
    expect((await ownChoice()).value).toBe("4");
    await userEvent.selectOptions(await ownChoice(), "");
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByRole("button", { name: "既定に戻す" })).toBeTruthy();
    expect(dialog.textContent).toContain("今（4 件）より増えることがあります");
  });

  it("既定を下げると、自分の数も読み直す", async () => {
    const limits = { implement: 2, "refine-scope": 2, "refine-priority": 1 };
    const fake = api()
      .on(`GET ${OWN}`, ownAnswer(3, false))
      .on(`PUT ${LIMITS}`, { changed: true, limit: 2 });
    await openAt("/settings");
    expect((await ownChoice()).value).toBe("3");
    fake.on(`GET ${LIMITS}`, limitsAnswer({}, { limits })).on(`GET ${OWN}`, ownAnswer(2, false));
    await userEvent.selectOptions(await choice(), "2");
    await waitFor(async () => expect((await ownChoice()).value).toBe("2"));
  });

  it("画面の数が古くて断られたら、理由を出し、既定も読み直す", async () => {
    const limits = { implement: 8, "refine-scope": 2, "refine-priority": 1 };
    const fake = api()
      .on(`GET ${OWN}`, ownAnswer(5))
      .on(`PUT ${OWN}`, { error: "画面の数が、今の数と違います" }, 409);
    await openAt("/settings");
    await ownChoice();
    fake.on(`GET ${LIMITS}`, limitsAnswer({}, { limits }));
    await userEvent.selectOptions(await ownChoice(), "");
    expect(await screen.findByText("画面の数が、今の数と違います")).toBeTruthy();
    await waitFor(async () => expect((await choice()).value).toBe("8"));
    expect((await ownChoice()).value).toBe("5");
  });

  it("自分の数を読めなくても、リポジトリの数は使える", async () => {
    api().on(`GET ${OWN}`, { error: "マイグレーションがまだです" }, 503);
    await openAt("/settings");
    expect((await choice()).value).toBe("3");
    expect(screen.queryByRole("combobox", { name: "実装の自分の上限" })).toBeNull();
  });
});
