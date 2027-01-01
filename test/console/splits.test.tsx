/**
 * 「Issue の状況」から、分割の案を読み、認める（console/src/components/split-dialog.tsx）
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, type FakeApi, MODES, modesAnswer, openAt, repository } from "./support.tsx";

const SPLITS = "/api/accounts/acme/splits";
const STATUS = "GET /api/accounts/acme/status";
const PLAN = "aaaaaaaaaaaa";
const NEXT_PLAN = "bbbbbbbbbbbb";

const issue = (number: number, place = "person") => ({
  issue: number,
  title: `題 ${number}`,
  pr: null,
  since: null,
  place,
  state: "問いへの答え待ち",
  reasons: ["確かめることがあって止まった"],
  todo: "コメントで答える",
  people: [],
  retry_at: null,
  slot: null,
  owner: null,
  waits_slot: null,
  hold: null,
  overlap_with: [],
});
const statusOf = (name: string, issues: readonly object[]) => ({
  repository: name,
  mode: "live",
  read_at: Date.now(),
  last_fired_at: null,
  stopped_until: null,
  issues,
});
const work = (name: string) => ({
  goal: `${name}の目的`,
  tasks: [`${name}の仕事`],
  acceptance: [`${name}の条件`],
});
const child = (key: string, over: object = {}) => ({
  key,
  title: `${key} を作る`,
  ...work(key),
  after: [],
  risk: "risk:moderate",
  effort: "effort:low",
  ...over,
});
const split = (over: object = {}) => ({
  issue: 7,
  title: "題 7",
  plan: PLAN,
  stage: "waiting",
  proposed_at: 1_800_000_000_000,
  children: [child("api"), child("screen", { after: ["api"], risk: "risk:severe" })],
  rest: work("残り"),
  covers: [{ criterion: "元の条件", by: ["screen", "rest"] }],
  ...over,
});
const listOf = (splits: readonly object[], name = "Acme/app") => ({
  repositories: [{ repository: name, splits }],
});
const withSplits = (splits: readonly object[]) =>
  adminApi()
    .on(STATUS, { repositories: [statusOf("Acme/app", [issue(7), issue(8)])] })
    .on(`GET ${SPLITS}`, listOf(splits));

const OPEN = "#7 の分割の案を見る";
const openPlan = async () => {
  await openAt("/status");
  await userEvent.click(await screen.findByRole("button", { name: OPEN }));
  return within(await screen.findByRole("dialog"));
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("分割の案を読む", () => {
  it("案を待つ Issue の行にだけ、ボタンを出す", async () => {
    withSplits([split()]);
    await openAt("/status");
    const mine = within(await screen.findByRole("region", { name: "人の番" }));
    const row = (await mine.findByRole("button", { name: OPEN })).closest("li");
    expect(row?.textContent).toContain("#7 題 7");
    expect(screen.getAllByRole("button", { name: /分割の案/u })).toHaveLength(1);
    expect(screen.queryByRole("region", { name: "分割の案" })).toBeNull();
  });

  it("人の番に行の無い Issue の案は、別にまとめて出す", async () => {
    withSplits([split({ issue: 40, title: null })]);
    await openAt("/status");
    const others = within(await screen.findByRole("region", { name: "分割の案" }));
    expect(others.getByRole("button", { name: "#40 の分割の案を見る" })).toBeTruthy();
  });

  it("子の見立てと順番を並べる", async () => {
    withSplits([split()]);
    const dialog = await openPlan();
    const [first, second] = dialog
      .getAllByRole("listitem")
      .filter((li) => li.parentElement?.tagName === "OL");
    expect(first?.textContent).toContain("1. api を作る");
    expect(first?.textContent).not.toContain("先に終わる必要のある子");
    for (const words of ["2. screen を作る", "risk:severe", "effort:low", "ある子: 1"]) {
      expect(second?.textContent).toContain(words);
    }
  });

  it("中身・残す仕事・受入条件の割り当ては開いて読め、リンクは Issue だけに向く", async () => {
    withSplits([split()]);
    const dialog = await openPlan();
    const shownIn = (summary: string) => dialog.getByText(summary).closest("details");
    expect(shownIn("1 の中身")?.open).toBe(false);
    await userEvent.click(dialog.getByText("1 の中身"));
    expect(shownIn("1 の中身")?.open).toBe(true);
    for (const words of ["apiの目的", "apiの仕事", "apiの条件"]) {
      expect(shownIn("1 の中身")?.textContent).toContain(words);
    }
    expect(shownIn("この Issue に残す仕事")?.textContent).toContain("残りの目的");
    expect(shownIn("元の受入条件の割り当て")?.textContent).toContain("元の条件 → 2・この Issue");
    const links = dialog.getAllByRole("link").map((link) => link.getAttribute("href"));
    expect(new Set(links)).toEqual(new Set(["https://github.com/Acme/app/issues/7"]));
  });
});

const APPROVE = "この案で分ける";
const CHANGED = "案が変わりました。読み直して、新しい案を確かめてください";
const press = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const disabled = async (name: string) =>
  (await screen.findByRole("button", { name })).hasAttribute("disabled");
const plansSent = (fake: FakeApi) =>
  fake.sent.filter(({ path }) => path === SPLITS).map(({ body }) => body);
const asked = (plan: string) => ({ repository: "Acme/app", issue: 7, plan });

it("開いている間に案が作り直されても、出ている案は替わらず、古い案では分かれずに新しい案が出る", async () => {
  const fake = withSplits([split()]);
  const dialog = await openPlan();
  // 読み直しが済んだことは、後ろの一覧に足した別の案のボタンで分かる
  const next = split({ plan: NEXT_PLAN, children: [child("new")] });
  fake.on(`GET ${SPLITS}`, listOf([next, split({ issue: 8 })]));
  // 読んだばかりの一覧は読み直さない（router.tsx の staleTime）ので、時計だけを進める
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
  window.dispatchEvent(new Event("visibilitychange"));
  await screen.findByRole("button", { name: "#8 の分割の案を見る", hidden: true });
  expect(dialog.getByText("1. api を作る")).toBeTruthy();
  fake.on(`POST ${SPLITS}`, { error: CHANGED }, 409);
  await press(APPROVE);
  await dialog.findByText("1. new を作る");
  expect(dialog.queryByText("1. api を作る")).toBeNull();
  expect(dialog.getByText(/下の新しい案は、まだ認めていません/u)).toBeTruthy();
  expect(plansSent(fake)).toEqual([asked(PLAN)]);
  fake.on(`POST ${SPLITS}`, { stage: "building" });
  await press(APPROVE);
  await waitFor(() => expect(plansSent(fake)).toEqual([asked(PLAN), asked(NEXT_PLAN)]));
});

describe("分割の案を認める", () => {
  it("認めると「分けています」になり、分け終えたら知らせて、行を読み直す", async () => {
    const fake = withSplits([split()]).on(`POST ${SPLITS}`, { stage: "building" });
    const dialog = await openPlan();
    fake.on(`GET ${SPLITS}`, listOf([split({ stage: "building" })]));
    await press(APPROVE);
    await dialog.findByText(/子の Issue を作っています/u);
    expect(await disabled("分けています…")).toBe(true);
    expect(plansSent(fake)).toEqual([asked(PLAN)]);
    fake
      .on(`GET ${SPLITS}`, listOf([]))
      .on(STATUS, { repositories: [statusOf("Acme/app", [issue(8)])] });
    await dialog.findByText(/分ける仕事が終わったか/u, {}, { timeout: 5000 });
    expect(dialog.queryByRole("button", { name: /分け/u })).toBeNull();
    await waitFor(() => expect(screen.queryByText("題 7", { selector: "li *" })).toBeNull());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }, 10_000);

  it("答えを待つ間は、二重に押せず、閉じない", async () => {
    const fake = withSplits([split()]).hang(`POST ${SPLITS}`);
    await openPlan();
    const button = screen.getByRole("button", { name: APPROVE });
    // 描き直しを待たない、続けての 2 回
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(await disabled("分けています…")).toBe(true);
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(plansSent(fake)).toHaveLength(1);
  });

  it("もう分け終えていた案を認めたら、知らせて、行を読み直す", async () => {
    const fake = withSplits([split()]).on(`POST ${SPLITS}`, { stage: "finished" });
    const dialog = await openPlan();
    fake
      .on(`GET ${SPLITS}`, listOf([]))
      .on(STATUS, { repositories: [statusOf("Acme/app", [issue(8)])] });
    await press(APPROVE);
    await dialog.findByText(/分ける仕事が終わったか/u);
    await waitFor(() => expect(screen.queryByText("題 7", { selector: "li *" })).toBeNull());
  });

  it.each([
    [403, "このリポジトリに書き込む権限が GitHub に無いので、認められません"],
    [409, "このリポジトリは「running」でないので、分けられません"],
    [502, "認められませんでした。時間をおいてやり直してください"],
  ])("断られた理由を出し、案はそのままで、また押せる（%i）", async (status, error) => {
    withSplits([split()]).on(`POST ${SPLITS}`, { error }, status);
    const dialog = await openPlan();
    await press(APPROVE);
    await dialog.findByText(error);
    expect(dialog.getByText("1. api を作る")).toBeTruthy();
    expect(await disabled(APPROVE)).toBe(false);
  });

  it("断られた後、待っている案が無くなっていれば、認めるボタンを消す", async () => {
    const fake = withSplits([split()]).on(`POST ${SPLITS}`, { error: CHANGED }, 409);
    const dialog = await openPlan();
    fake.on(`GET ${SPLITS}`, listOf([]));
    await press(APPROVE);
    await dialog.findByText(/認めるのを待つ案は、もうありません/u);
    expect(dialog.queryByRole("button", { name: APPROVE })).toBeNull();
  });

  it("途中で止まった分割は、続きから作れる。直す点のコメントは勧めない", async () => {
    const fake = withSplits([split({ stage: "stopped" })]).on(`POST ${SPLITS}`, {
      stage: "building",
    });
    await openAt("/status");
    await userEvent.click(
      await screen.findByRole("button", { name: `${OPEN}（途中で止まりました）` }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.queryByText(/直す点をコメント/u)).toBeNull();
    await press("続きから作る");
    await waitFor(() => expect(plansSent(fake)).toEqual([asked(PLAN)]));
  });

  it("分けている途中の案は、開いても押せない", async () => {
    withSplits([split({ stage: "building" })]);
    await openAt("/status");
    await userEvent.click(await screen.findByRole("button", { name: `${OPEN}（分けています）` }));
    expect(await disabled("分けています…")).toBe(true);
  });
});

it("キーボードだけで、開く・読む・認める・閉じるができ、フォーカスは開いたボタンに戻る", async () => {
  const fake = withSplits([split()]).on(`POST ${SPLITS}`, { stage: "building" });
  await openAt("/status");
  const opener = await screen.findByRole("button", { name: OPEN });
  opener.focus();
  await userEvent.keyboard("{Enter}");
  const dialog = within(await screen.findByRole("dialog"));
  const summary = dialog.getByText("1 の中身");
  for (let i = 0; i < 5 && document.activeElement !== summary; i += 1) await userEvent.tab();
  expect(document.activeElement).toBe(summary);
  const approve = dialog.getByRole("button", { name: APPROVE });
  for (let i = 0; i < 5 && document.activeElement !== approve; i += 1) await userEvent.tab();
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(plansSent(fake)).toEqual([asked(PLAN)]));
  await waitFor(() => expect(approve.textContent).toBe(APPROVE));
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

it("リポジトリを切り替えると、開いていたダイアログは閉じる", async () => {
  const names = ["Acme/app", "Acme/site"];
  adminApi()
    .on(
      `GET ${MODES}`,
      modesAnswer({ repositories: names.map((n) => repository({ repository: n })) }),
    )
    .on(STATUS, { repositories: names.map((n) => statusOf(n, [issue(7)])) })
    .on(`GET ${SPLITS}`, {
      repositories: names.map((n) => ({ repository: n, splits: [split()] })),
    });
  const router = await openAt("/status?account=acme&repository=Acme%2Fapp");
  await userEvent.click(await screen.findByRole("button", { name: OPEN }));
  await screen.findByRole("dialog");
  // ダイアログの後ろの切り替えは押せないので、切り替えが変える URL のほうを動かす（ブラウザの「戻る」と同じ）
  await router.navigate({ to: "/status", search: { account: "acme", repository: "Acme/site" } });
  expect(await screen.findByRole("heading", { name: "Acme/site" })).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
