/**
 * 「起動用 API」の画面の、使い方を選ぶ欄（console/src/components/port-order-choice.tsx・own-port-order.tsx）と「使う順」
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminApi,
  openAt,
  OWN_PORT_ORDER,
  ownPortOrderAnswer,
  PORT_ORDER,
  portOf,
  portOrderAnswer,
  PORTS,
  portsAnswer,
} from "./support.tsx";

const PUT = `PUT ${PORT_ORDER}`;
const GET = `GET ${PORT_ORDER}`;

const section = () => screen.findByRole("region", { name: "起動用 API の使い方" });
const button = async (name: string) => within(await section()).findByRole("button", { name });
const pressed = async () =>
  within(await section())
    .queryAllByRole("button", { pressed: true })
    .map((one) => one.textContent);
const order = async (login = "dev-a") => {
  const region = await screen.findByRole("region", { name: `${login} の起動用 API を使う順` });
  return [...region.querySelectorAll("dd")].map((dd) => dd.textContent);
};

/** 実装は、main が 1 番めと 3 番め（大文字と小文字だけが違う）・sub が 2 番め */
const ofThree = () => {
  const ports = [
    portOf({ kind: "implement", label: "main" }),
    portOf({ kind: "implement", label: "sub", slot: 1 }),
    portOf({ kind: "implement", label: "Main", slot: 2 }),
    portOf({ kind: "refine", label: "main" }),
    portOf({ kind: "", label: "spare" }),
  ];
  return adminApi().on(`GET ${PORTS}`, portsAnswer({ ports }));
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("起動用 API の使い方", () => {
  it("管理する人が切り替えると、画面に出ていた値も送り、「使う順」も替わる", async () => {
    const api = ofThree().on(PUT, { changed: true, order: "rotate" });
    await openAt("/ports");
    expect(await pressed(), "何も選んでいなければ、上から順").toEqual(["上から順"]);
    expect((await section()).textContent).toContain("1 つずつ別のアカウントとして数えます");
    expect((await order())[1]).toBe(
      "main（実装・1 番め） → sub（実装・2 番め） → Main（実装・3 番め） → spare（フォールバック）",
    );

    api.on(GET, portOrderAnswer("rotate"));
    await userEvent.click(await button("交互"));
    await waitFor(async () => expect(await pressed()).toEqual(["交互"]));
    expect(api.sent).toMatchObject([
      { path: PORT_ORDER, body: { repository: "Acme/app", order: "rotate", shown: "first" } },
    ]);
    expect(await order()).toEqual([
      "main（リファインメント） → spare（フォールバック）",
      "main（実装・1 番め → 3 番め）と sub（実装・2 番め）を交互に使う → spare（フォールバック）",
    ]);
  });

  it("画面の値が古くて断られたら、理由を出し、読み直して今の値を出す", async () => {
    const api = ofThree().on(PUT, { error: "読み直してください" }, 409);
    await openAt("/ports");
    expect(await pressed()).toEqual(["上から順"]);
    api.on(GET, portOrderAnswer("most-room"));
    await userEvent.click(await button("交互"));
    expect(await screen.findByText("読み直してください")).toBeTruthy();
    await waitFor(async () => expect((await section()).textContent).toContain("残りの多い順"));
    expect(await pressed()).toEqual([]);
  });

  it("管理しない人には、既定は値だけを見せ、既定を選ぶ欄を出さない", async () => {
    adminApi().on(GET, portOrderAnswer("rotate", false));
    await openAt("/ports");
    expect((await section()).textContent).toContain("既定の使い方: 交互");
    expect(within(await section()).queryByRole("button")).toBeNull();
  });
});

describe("選ぶ欄に無い使い方", () => {
  it("残りの多い順は、今の値として見せ、戻せないことを書く", async () => {
    ofThree().on(GET, portOrderAnswer("most-room"));
    await openAt("/ports");
    expect(await pressed()).toEqual([]);
    const { textContent: text } = await section();
    expect(text).toContain("既定の使い方: 残りの多い順");
    expect(text).toContain("戻せません");
    expect((await order())[1]).toMatch(/のうち残りの多いもの → spare（フォールバック）$/u);
  });

  it("まだ伝わっていなければ、分からないと見せる。そこから選べる", async () => {
    const api = ofThree().on(GET, portOrderAnswer(null)).on(PUT, { changed: true, order: "first" });
    await openAt("/ports");
    expect(await pressed()).toEqual([]);
    expect((await section()).textContent).toContain("既定の使い方: 分かりません");
    expect((await order())[1]).toContain("（どれが先かは分かりません） → spare");
    api.on(GET, portOrderAnswer("first"));
    await userEvent.click(await button("上から順"));
    await waitFor(async () => expect(await pressed()).toEqual(["上から順"]));
    expect(api.sent.at(-1)?.body).toMatchObject({ order: "first", shown: null });
  });

  it("台帳に無いリポジトリでは欄を出さず、順は分からないとする", async () => {
    ofThree().on(GET, { order: "first", repositories: [] });
    await openAt("/ports");
    expect((await order())[1]).toContain("分かりません");
    expect(screen.queryByRole("region", { name: "起動用 API の使い方" })).toBeNull();
  });

  it("使い方を読めなければ、理由を出し、順は分からないとする", async () => {
    ofThree().on(GET, { error: "使い方を読めません" }, 500);
    await openAt("/ports");
    expect(await screen.findByText("使い方を読めません")).toBeTruthy();
    expect((await order())[1]).toContain("分かりません");
  });
});

describe("自分の使い方", () => {
  const PUT_OWN = `PUT ${OWN_PORT_ORDER}`;
  const GET_OWN = `GET ${OWN_PORT_ORDER}`;
  const ownChoice = async () =>
    within(await section()).findByRole<HTMLSelectElement>("combobox", { name: /自分の使い方$/u });
  const picked = async () => (await ownChoice()).selectedOptions[0]?.textContent;

  it("管理しない人も選べ、「使う順」は自分の選択に替わる。既定に戻すと、既定の順に戻る", async () => {
    const api = ofThree().on(GET, portOrderAnswer("first", false)).on(PUT_OWN, { changed: true });
    await openAt("/ports");
    expect(await picked()).toBe("既定と同じ（上から順）");

    api.on(GET_OWN, ownPortOrderAnswer({ "dev-a": "rotate" }));
    await userEvent.selectOptions(await ownChoice(), "交互");
    await waitFor(async () => expect((await order())[1]).toContain("を交互に使う"));
    expect(await picked()).toBe("交互");
    expect((await section()).textContent, "既定は変わらない").toContain("既定の使い方: 上から順");

    api.on(GET_OWN, ownPortOrderAnswer());
    await userEvent.selectOptions(await ownChoice(), "");
    await waitFor(async () => expect((await order())[1]).toContain("main（実装・1 番め） → sub"));
    expect(api.sent.map(({ path, body }) => ({ path, body }))).toEqual([
      {
        path: OWN_PORT_ORDER,
        body: { repository: "Acme/app", order: "rotate", shown: { own: null, shared: "first" } },
      },
      {
        path: OWN_PORT_ORDER,
        body: { repository: "Acme/app", order: null, shown: { own: "rotate", shared: "first" } },
      },
    ]);
  });

  it("読み直しが返らなくても、選んだものを画面に入れ、ほかの人の選択は消さない", async () => {
    const both = ["dev-a", "dev-b"].flatMap((login) => [
      portOf({ login, label: "main" }),
      portOf({ login, label: "sub", slot: 1 }),
    ]);
    const api = adminApi()
      .on(`GET ${PORTS}`, portsAnswer({ ports: both }))
      .on(GET_OWN, ownPortOrderAnswer({ "dev-b": "rotate" }))
      .on(PUT_OWN, { changed: true });
    await openAt("/ports");
    expect((await order())[1]).toContain(" → ");
    expect((await order("dev-b"))[1]).toContain("を交互に使う");
    api.hang(GET_OWN);
    await userEvent.selectOptions(await ownChoice(), "交互");
    await waitFor(async () => expect((await order())[1]).toContain("を交互に使う"));
    expect((await order("dev-b"))[1]).toContain("を交互に使う");
  });

  it("断られたら、理由を出し、既定も読み直す", async () => {
    const api = ofThree().on(PUT_OWN, { error: "読み直してください" }, 409);
    await openAt("/ports");
    await ownChoice();
    api.on(GET, portOrderAnswer("rotate"));
    await userEvent.selectOptions(await ownChoice(), "交互");
    expect(await screen.findByText("読み直してください")).toBeTruthy();
    await waitFor(async () => expect(await picked()).toBe("既定と同じ（交互）"));
  });

  it("自分の選択を読めなければ、理由を出し、選ぶ欄を出さず、順は分からないとする", async () => {
    ofThree().on(GET_OWN, { error: "自分の使い方を読めません" }, 503);
    await openAt("/ports");
    expect(await screen.findByText("自分の使い方を読めません")).toBeTruthy();
    expect((await order())[1]).toContain("どれが先かは分かりません");
    expect(within(await section()).queryByRole("combobox")).toBeNull();
    expect(await pressed(), "既定は、そのまま選べる").toEqual(["上から順"]);
  });
});
