/**
 * 「起動用 API」の画面の、使い方を選ぶ欄（console/src/components/port-order-choice.tsx）と「使う順」
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminApi,
  openAt,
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
const order = async () => {
  const region = await screen.findByRole("region", { name: "dev-a の起動用 API を使う順" });
  return [...region.querySelectorAll("dd")].map((dd) => dd.textContent);
};

/** 実装は、main が 1 番めと 3 番め（大文字と小文字だけが違う）・sub が 2 番め */
const PORTS_OF_THREE = portsAnswer({
  ports: [
    portOf({ kind: "implement", label: "main" }),
    portOf({ kind: "implement", label: "sub", slot: 1 }),
    portOf({ kind: "implement", label: "Main", slot: 2 }),
    portOf({ kind: "refine", label: "main" }),
    portOf({ kind: "", label: "spare" }),
  ],
});
const ofThree = () => adminApi().on(`GET ${PORTS}`, PORTS_OF_THREE);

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

  it("管理しない人には、今の使い方だけを見せ、選ぶ欄を出さない", async () => {
    adminApi().on(GET, portOrderAnswer("rotate", false));
    await openAt("/ports");
    expect((await section()).textContent).toContain("今の使い方: 交互");
    expect((await section()).textContent).not.toContain("上から順");
    expect(within(await section()).queryByRole("button")).toBeNull();
  });
});

describe("選ぶ欄に無い使い方", () => {
  it("残りの多い順は、今の値として見せ、戻せないことを書く", async () => {
    ofThree().on(GET, portOrderAnswer("most-room"));
    await openAt("/ports");
    expect(await pressed()).toEqual([]);
    const { textContent: text } = await section();
    expect(text).toContain("今の使い方: 残りの多い順");
    expect(text).toContain("戻せません");
    expect((await order())[1]).toMatch(/のうち残りの多いもの → spare（フォールバック）$/u);
  });

  it("まだ伝わっていなければ、分からないと見せる。そこから選べる", async () => {
    const api = ofThree().on(GET, portOrderAnswer(null)).on(PUT, { changed: true, order: "first" });
    await openAt("/ports");
    expect(await pressed()).toEqual([]);
    expect((await section()).textContent).toContain("今の使い方: 分かりません");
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

  it("アカウントの名前の無いものは、1 つずつ別のアカウントとして「交互」に入れる", async () => {
    const ports = [portOf({ label: "" }), portOf({ label: "", slot: 1 })];
    adminApi().on(`GET ${PORTS}`, portsAnswer({ ports })).on(GET, portOrderAnswer("rotate"));
    await openAt("/ports");
    expect((await order())[1]).toBe("dev-a（実装・1 番め）と dev-a（実装・2 番め）を交互に使う");
  });
});
