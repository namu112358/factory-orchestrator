/**
 * 管理画面の「Issue の状況」（console/src/routes/status.tsx）
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { formatShortTime, formatTime } from "../../console/src/lib/words.ts";
import { adminApi, MODES, modesAnswer, openAt, repository } from "./support.tsx";

const STATUS = "GET /api/accounts/acme/status";
const issue = (over: Record<string, unknown> = {}) => ({
  issue: 7,
  title: "書き出しを直す",
  pr: null,
  since: null,
  place: "person",
  state: "問いへの答え待ち",
  reasons: ["確かめることがあって止まった"],
  todo: "コメントで答える",
  people: ["dev-a"],
  retry_at: null,
  slot: null,
  owner: null,
  waits_slot: null,
  hold: null,
  overlap_with: [],
  ...over,
});
const answer = (over: Record<string, unknown> = {}) => ({
  repositories: [
    {
      repository: "Acme/app",
      mode: "live",
      read_at: Date.now(),
      last_fired_at: null,
      stopped_until: null,
      list_unread: false,
      issues: [issue()],
      ...over,
    },
  ],
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("PR のある Issue から、その PR のトレースを開ける", async () => {
  const manual = issue({ issue: 9, title: "手で進める", place: "manual", pr: 31 });
  adminApi().on(STATUS, answer({ issues: [issue({ pr: 30 }), manual, issue({ issue: 8 })] }));
  await openAt("/status");
  const link = await screen.findByRole("link", { name: "PR #30 のトレース" });
  expect(link.getAttribute("href")).toBe("/trace?repository=Acme%2Fapp&pr=30");
  expect(screen.getAllByText(/のトレース$/u)).toHaveLength(2);
});

describe("一覧を読み切れなかった知らせ", () => {
  it("直近の読み取りで一覧を読み切れなかったことを、読み切れるまで出す", async () => {
    const api = adminApi().on(STATUS, answer({ list_unread: true }));
    await openAt("/status");
    const shown = await screen.findByText(/最後まで読めませんでした/u);
    expect(shown.textContent).toContain("前に読んだときのもの");
    cleanup();
    api.on(STATUS, answer());
    await openAt("/status");
    await screen.findByRole("region", { name: "人の番" });
    expect(screen.queryByText(/最後まで読めませんでした/u)).toBeNull();
  });

  it("控えがまだ無くても、読み切れなかったことを出す。止めた間は出さない", async () => {
    const empty = { list_unread: true, read_at: null, issues: [] };
    const api = adminApi().on(STATUS, answer(empty));
    await openAt("/status");
    const shown = await screen.findByText(/最後まで読めませんでした/u);
    expect(shown.textContent).not.toContain("下の一覧");
    expect(screen.getByText(/まだ読み取っていません/u)).toBeTruthy();
    for (const over of [empty, { list_unread: true }]) {
      cleanup();
      api.on(STATUS, answer({ ...over, mode: "paused" }));
      await openAt("/status");
      await screen.findByText(/止めているので/u);
      expect(screen.queryByText(/最後まで読めませんでした/u)).toBeNull();
    }
  });
});

describe("Issue の状況", () => {
  it("人の番の Issue に、理由と、だれが何をするかを出す", async () => {
    adminApi().on(STATUS, answer());
    await openAt("/status");
    const mine = within(await screen.findByRole("region", { name: "人の番" }));
    const link = mine.getByRole("link", { name: "#7 書き出しを直す" });
    expect(link.getAttribute("href")).toBe("https://github.com/Acme/app/issues/7");
    const reason = mine.getByText("確かめることがあって止まった").closest("details");
    expect(reason?.open).toBe(false);
    await userEvent.click(mine.getByText("理由"));
    expect(reason?.open).toBe(true);
    expect(mine.getByText("次（dev-a）: コメントで答える")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "自動で進行中" })).toBeNull();
    expect(screen.queryByText(/古い可能性/u)).toBeNull();
  });

  it("必須の検査を動かし直している Issue に、次の時刻を出す", async () => {
    const at = Date.UTC(2026, 11, 27, 1, 0);
    adminApi().on(
      STATUS,
      answer({ issues: [issue({ place: "running", todo: null, retry_at: at })] }),
    );
    await openAt("/status");
    const running = within(await screen.findByRole("region", { name: "自動で進行中" }));
    expect(running.getByText(/次の動かし直し: .*ごろ/u)).toBeTruthy();
    // 人がすることが無ければ、理由を畳まずに出す
    expect(running.getByText("確かめることがあって止まった").closest("details")).toBeNull();
  });

  it("日時は、今年のものだけ年を省く", async () => {
    const year = new Date().getFullYear();
    const at = (y: number) => new Date(y, 0, 2, 3, 4).getTime();
    adminApi().on(
      STATUS,
      answer({ issues: [issue({ since: at(year) }), issue({ issue: 8, since: at(year - 1) })] }),
    );
    await openAt("/status");
    expect(await screen.findByText("1/2 3:04 から")).toBeTruthy();
    expect(screen.getByText(`${year - 1}/01/02 3:04 から`)).toBeTruthy();
  });

  it("自動に回っていない Issue は、先に片付ける理由ごとに、多い順でまとめる", async () => {
    const manual = (n: number, reasons: string[]) =>
      issue({ issue: n, title: `題 ${n}`, place: "manual", reasons, todo: "頼む" });
    adminApi().on(
      STATUS,
      answer({
        issues: [
          manual(1, ["優先度が無い"]),
          manual(2, ["印がある", "危険"]),
          manual(3, ["印がある"]),
        ],
      }),
    );
    await openAt("/status");
    const region = await screen.findByRole("region", { name: "自動に回っていない" });
    const groups = within(region).getAllByRole("group");
    expect(groups.map((g) => g.querySelector("summary")?.textContent)).toEqual([
      "2 件　印がある次: 頼む",
      "1 件　優先度が無い次: 頼む",
    ]);
    await userEvent.click(within(region).getByText(/印がある/u));
    expect(within(region).getByText("ほかの理由: 危険")).toBeTruthy();
  });

  it("読み取りが止まっている・まだ無いことを伝える", async () => {
    const api = adminApi().on(STATUS, answer({ read_at: Date.now() - 3 * 60 * 60 * 1000 }));
    await openAt("/status");
    expect(await screen.findByText(/毎時の読み取りが止まっています/u)).toBeTruthy();
    cleanup();
    api.on(STATUS, answer({ read_at: null, issues: [] }));
    await openAt("/status");
    expect(await screen.findByText(/まだ読み取っていません/u)).toBeTruthy();
  });

  it("見直しが全部止まっている間だけ、理由と動き出す見込みの時刻を出す", async () => {
    const soon = Date.now() + 20 * 60_000;
    const api = adminApi().on(STATUS, answer({ stopped_until: soon }));
    await openAt("/status");
    const shown = await screen.findByText(/見直しが止まっています/u);
    expect(shown.textContent).toContain("GitHub の読みの上限");
    expect(shown.textContent).toContain(`${formatShortTime(soon)} ごろに動き出す`);
    for (const over of [
      { stopped_until: null },
      { stopped_until: Date.now() - 1 },
      { stopped_until: soon, mode: "paused" },
    ]) {
      cleanup();
      api.on(STATUS, answer(over));
      await openAt("/status");
      await screen.findByRole("region", { name: "人の番" });
      expect(screen.queryByText(/見直しが止まっています/u), JSON.stringify(over)).toBeNull();
    }
  });

  it("わざと止めたリポジトリは、読み取りの故障と見せない", async () => {
    const old = Date.now() - 3 * 60 * 60 * 1000;
    const api = adminApi().on(STATUS, answer({ mode: "paused", read_at: old }));
    await openAt("/status");
    expect(await screen.findByText(/止める前のものです/u)).toBeTruthy();
    expect(screen.queryByText(/毎時の読み取りが止まっています/u)).toBeNull();
    cleanup();
    api.on(STATUS, answer({ mode: "paused", read_at: null, issues: [] }));
    await openAt("/status");
    expect(await screen.findByText(/止めているので、読み取りません/u)).toBeTruthy();
  });

  describe("動かし方を切り替えて、すぐ戻る", () => {
    const apiIn = (mode: "paused" | "shadow") =>
      adminApi()
        .on(STATUS, answer({ mode }))
        .on(`GET ${MODES}`, modesAnswer({ repositories: [repository({ mode })] }))
        .on(`PUT ${MODES}`, { ok: true });
    /** 「動かし方と枠」で「shadow」にして、「Issue の状況」に戻る。戻った後の答えは after が返す */
    const switchAndReturn = async (after: () => void) => {
      await userEvent.click(await screen.findByRole("link", { name: "動かし方と枠" }));
      const shadow = await screen.findByRole("button", { name: "shadow" });
      after();
      await userEvent.click(shadow);
      await waitFor(() => expect(shadow.getAttribute("aria-pressed")).toBe("true"));
      await userEvent.click(screen.getByRole("link", { name: "Issue の状況" }));
    };

    it("読み直しが遅くても、切り替える前の姿を出さない", async () => {
      apiIn("paused");
      await openAt("/status");
      expect(await screen.findByText("stop")).toBeTruthy();
      await switchAndReturn(() => apiIn("shadow").hang(STATUS));
      expect(await screen.findByText("読み込んでいます…")).toBeTruthy();
      expect(screen.queryByText("stop")).toBeNull();
    });

    it("切り替えが届かなかったときは、読めていた中身を残し、いつの内容かを添える", async () => {
      const api = apiIn("paused");
      await openAt("/status");
      expect(await screen.findByText("stop")).toBeTruthy();
      await userEvent.click(screen.getByRole("link", { name: "動かし方と枠" }));
      const shadow = await screen.findByRole("button", { name: "shadow" });
      api.expireAccess();
      await userEvent.click(shadow);
      await screen.findByText(/に読み込んだ内容です/u);
      await userEvent.click(screen.getByRole("link", { name: "Issue の状況" }));
      expect(await screen.findByText("stop")).toBeTruthy();
      expect(await screen.findByText(/に読み込んだ内容です/u)).toBeTruthy();
    });

    it("最初の読み込みが終わる前に切り替えても、読み直して切り替えた後の姿を出す", async () => {
      apiIn("paused").hang(STATUS);
      await openAt("/status");
      await switchAndReturn(() => apiIn("shadow"));
      expect(await screen.findByText("shadow")).toBeTruthy();
    });
  });

  it("読めなければ理由を出す", async () => {
    adminApi().on(STATUS, { error: "読めません" }, 500);
    await openAt("/status");
    expect(await screen.findByText("読めません")).toBeTruthy();
  });
});

const POLICIES = "/api/accounts/acme/policies";
const textOf = (allowed: string): string =>
  `### 変えてよいこと\n\n${allowed}\n\n### 含まないこと\n\nお金の上限\n\n### 戻し方\n\nPR を戻す`;
const listOf = (issues: Record<number, string>, admin = true) => {
  const proposals = Object.entries(issues).map(([number, allowed]) => {
    const written = { author: "dev-b", updated_at: 1_800_000_000_000 };
    return { issue: Number(number), text: textOf(allowed), ...written };
  });
  return { repositories: [{ repository: "Acme/app", admin, proposals, approvals: [] }] };
};
const withPolicies = (policies: unknown) =>
  adminApi()
    .on(STATUS, answer({ issues: [issue(), issue({ issue: 8, place: "running" })] }))
    .on(`GET ${POLICIES}`, policies);
const approveButton = () => screen.findByRole("button", { name: "この方針を承認する" });
const openProposal = async (number = 7) => {
  await openAt("/status");
  await userEvent.click(await screen.findByRole("button", { name: `#${number} の方針の案を読む` }));
  return within(await screen.findByRole("dialog"));
};

describe("方針の案", () => {
  it("人の番の行から案を開き、キーボードだけで、出ている文のまま承認できる", async () => {
    const fake = withPolicies(listOf({ 7: "宛先" })).on(`POST ${POLICIES}`, { commented: true });
    await openAt("/status");
    const mine = within(await screen.findByRole("region", { name: "人の番" }));
    (await mine.findByRole("button", { name: "#7 の方針の案を読む" })).focus();
    await userEvent.keyboard("{Enter}");
    const dialog = within(await screen.findByRole("dialog"));
    for (const title of ["変えてよいこと", "含まないこと", "戻し方"]) {
      expect(dialog.getByRole("heading", { name: title })).toBeTruthy();
    }
    expect(dialog.getByText(/Approve を待たずにマージされます/u)).toBeTruthy();
    const card = document.querySelector("[data-slot=card]");
    const button = await approveButton();
    for (let i = 0; i < 5 && document.activeElement !== button; i += 1) await userEvent.tab();
    expect(document.activeElement).toBe(button);
    fake.on(`GET ${POLICIES}`, listOf({}));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(card?.contains(document.activeElement)).toBe(true));
    expect(fake.sent.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", POLICIES, { repository: "Acme/app", issue: 7, text: textOf("宛先") }],
    ]);
  });

  it("開いている間に案が替わったら、古い案は承認されず、新しい案が出る", async () => {
    const fake = withPolicies(listOf({ 7: "前の範囲" }));
    const dialog = await openProposal();
    fake
      .on(`GET ${POLICIES}`, listOf({ 7: "新しい範囲" }))
      .on(`POST ${POLICIES}`, { error: "画面の案が、今の案と違います" }, 409);
    await userEvent.click(await approveButton());
    expect(await dialog.findByText("新しい範囲")).toBeTruthy();
    expect(dialog.queryByText("前の範囲")).toBeNull();
    expect(dialog.getByRole("status").textContent).toContain("まだ承認していません");
    expect(fake.sent).toHaveLength(1);
    fake.on(`POST ${POLICIES}`, { commented: true });
    await userEvent.click(await approveButton());
    await waitFor(() => expect(fake.sent).toHaveLength(2));
    expect(fake.sent[1]?.body).toMatchObject({ text: textOf("新しい範囲") });
    // 開いたボタンが残っていれば、閉じた後のフォーカスはそこに戻る
    const opener = await screen.findByRole("button", { name: "#7 の方針の案を読む" });
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("承認を待つ案がもう無ければ、承認のボタンを出さない", async () => {
    const fake = withPolicies(listOf({ 7: "宛先" }));
    const dialog = await openProposal();
    fake
      .on(`GET ${POLICIES}`, listOf({}))
      .on(`POST ${POLICIES}`, { error: "閉じた Issue の案は承認できません" }, 409);
    await userEvent.click(await approveButton());
    expect(await dialog.findByText(/待っている案はもうありません/u)).toBeTruthy();
    expect(dialog.queryByText("宛先")).toBeNull();
    expect(dialog.queryByRole("button", { name: /承認/u })).toBeNull();
  });

  it("Issue へのコメントを書けていなければ、承認が有効なことを伝え、もう一度押せる", async () => {
    const fake = withPolicies(listOf({ 7: "宛先" })).on(`POST ${POLICIES}`, { commented: false });
    const dialog = await openProposal();
    fake.on(`GET ${POLICIES}`, listOf({}));
    await userEvent.click(await approveButton());
    expect(await dialog.findByText(/承認は有効ですが/u)).toBeTruthy();
    fake.on(`POST ${POLICIES}`, { commented: true });
    await userEvent.click(await approveButton());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fake.sent).toHaveLength(2);
  });

  it("人の番に行の無い Issue の案も開け、管理しない人には承認を出さない", async () => {
    withPolicies(listOf({ 8: "宛先" }, false));
    const dialog = await openProposal(8);
    expect(screen.getByRole("region", { name: "方針の案", hidden: true })).toBeTruthy();
    expect(dialog.getByText(/承認できるのは/u)).toBeTruthy();
    expect(dialog.queryByRole("button", { name: /承認/u })).toBeNull();
  });
});

const approval = (over: Record<string, unknown> = {}) => ({
  id: "a-7",
  issue: 7,
  text: textOf("宛先"),
  approved_by: "dev-b",
  approved_at: 1_800_000_000_000,
  expires_at: 1_802_592_000_000,
  comment_id: 1,
  active: true,
  ...over,
});
const approvedOf = (approvals: readonly object[], { admin = true, waiting = {} } = {}) => ({
  repositories: listOf(waiting, admin).repositories.map((r) => ({ ...r, approvals })),
});
const approvedSection = async () =>
  within(await screen.findByRole("region", { name: "承認した方針" }));
const revoke = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "#7 の承認を取り消す" }));
  await userEvent.click(await screen.findByRole("button", { name: "取り消す" }));
};

describe("承認した方針", () => {
  it("有効なものだけを、Issue・範囲・期限で並べ、管理しない人には取り消しを出さない", async () => {
    const both = [approval(), approval({ id: "a-8", issue: 8, active: false })];
    withPolicies(approvedOf(both, { admin: false }));
    await openAt("/status");
    const section = await approvedSection();
    expect(section.getByRole("link", { name: "#7 書き出しを直す" })).toBeTruthy();
    expect(section.getByText("宛先")).toBeTruthy();
    expect(section.getByText(/^期限/u).textContent).toContain(formatTime(1_802_592_000_000));
    expect(section.queryByRole("link", { name: /#8/u })).toBeNull();
    expect(section.queryByRole("button")).toBeNull();
  });

  it("キーボードだけで、確かめてから取り消せる", async () => {
    const fake = withPolicies(approvedOf([approval()])).on(`DELETE ${POLICIES}`, { revoked: true });
    await openAt("/status");
    (await screen.findByRole("button", { name: "#7 の承認を取り消す" })).focus();
    await userEvent.keyboard("{Enter}");
    const send = await screen.findByRole("button", { name: "取り消す" });
    expect(fake.sent).toHaveLength(0);
    for (let i = 0; i < 3 && document.activeElement !== send; i += 1) await userEvent.tab();
    expect(document.activeElement).toBe(send);
    fake.on(`GET ${POLICIES}`, approvedOf([]));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("region", { name: "承認した方針" })).toBeNull());
    expect(fake.sent).toMatchObject([{ method: "DELETE", path: POLICIES, body: { id: "a-7" } }]);
    // 開いたボタンは消えるので、一覧のあった所に戻す（カードの先頭に戻すと、画面の外になる）
    const last = screen.getByRole("region", { name: "自動で進行中" });
    await waitFor(() => expect(document.activeElement).toBe(last.nextElementSibling));
  });
});

describe("承認した方針のコメントの書き直し", () => {
  const unwritten = approval({ comment_id: null });
  const REWRITE = "#7 のコメントを書き直す";
  const rewrite = async () => userEvent.click(await screen.findByRole("button", { name: REWRITE }));

  it("書けていないときだけ、同じ文をもう一度送り、書けたらボタンが消える", async () => {
    const fake = withPolicies(approvedOf([unwritten])).on(`POST ${POLICIES}`, { commented: false });
    await openAt("/status");
    await rewrite();
    expect(await screen.findByText(/コメントはまだ書けていません（/u)).toBeTruthy();
    // 送る前の読み直しではまだ書けておらず、送った後の読み直しで書けている
    fake.answers.set(`POST ${POLICIES}`, () => {
      fake.on(`GET ${POLICIES}`, approvedOf([approval()]));
      return { status: 200, body: { commented: true } };
    });
    await rewrite();
    await waitFor(() => expect(screen.queryByRole("button", { name: REWRITE })).toBeNull());
    const body = { repository: "Acme/app", issue: 7, text: textOf("宛先") };
    expect(fake.sent).toMatchObject([{ body }, { body }]);
    expect(document.activeElement?.contains(screen.getByText("承認した範囲"))).toBe(true);
  });

  it("書き直しに失敗した後で取り消したら、承認は有効だという知らせを残さない", async () => {
    const fake = withPolicies(approvedOf([unwritten]))
      .on(`POST ${POLICIES}`, { commented: false })
      .on(`DELETE ${POLICIES}`, { revoked: true });
    await openAt("/status");
    await rewrite();
    expect(await screen.findByText(/承認は有効です/u)).toBeTruthy();
    fake.on(`GET ${POLICIES}`, approvedOf([]));
    await revoke();
    await waitFor(() => expect(screen.queryByRole("region", { name: "承認した方針" })).toBeNull());
  });

  it("書き直しに失敗した後で、ほかの人が取り消したら、有効だという知らせを残さない", async () => {
    const fake = withPolicies(approvedOf([unwritten]));
    fake.answers.set(`POST ${POLICIES}`, () => {
      fake.on(`GET ${POLICIES}`, approvedOf([]));
      return { status: 200, body: { commented: false } };
    });
    await openAt("/status");
    await rewrite();
    await waitFor(() => expect(screen.queryByRole("region", { name: "承認した方針" })).toBeNull());
  });

  it("取り消しを断られた後で書き直したら、書き直しの結果を出す", async () => {
    withPolicies(approvedOf([unwritten]))
      .on(`DELETE ${POLICIES}`, { error: "断った理由" }, 403)
      .on(`POST ${POLICIES}`, { commented: false });
    await openAt("/status");
    await revoke();
    await screen.findByText("#7: 断った理由");
    await rewrite();
    expect(await screen.findByText(/^#7: コメントはまだ書けていません/u)).toBeTruthy();
    expect(screen.queryByText(/断った理由/u)).toBeNull();
  });

  it("開いている間に取り消されていたら、承認し直さない", async () => {
    const fake = withPolicies(approvedOf([unwritten]));
    await openAt("/status");
    await screen.findByRole("button", { name: REWRITE });
    fake.on(`GET ${POLICIES}`, approvedOf([{ ...unwritten, active: false }]));
    await rewrite();
    expect(await screen.findByText(/コメントは書きませんでした/u)).toBeTruthy();
    expect(fake.sent).toHaveLength(0);
  });

  it("案が消えていて断られたら、承認は有効なままだと伝える", async () => {
    withPolicies(approvedOf([unwritten])).on(`POST ${POLICIES}`, { error: "違います" }, 409);
    await openAt("/status");
    await rewrite();
    expect(await screen.findByText(/承認は有効なままです/u)).toBeTruthy();
  });

  it("新しい案が待っている間は、前の文では書けないので、出さない", async () => {
    withPolicies(approvedOf([unwritten], { waiting: { 7: "新しい範囲" } }));
    await openAt("/status");
    expect((await approvedSection()).queryByRole("button", { name: REWRITE })).toBeNull();
  });
});
