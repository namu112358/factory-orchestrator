import type { Port } from "./api.ts";
import type { PortOrderChoices, PortUse } from "./port-order-api.ts";

export const PORT_USES = [
  {
    order: "first",
    label: "上から順",
    note: "いつも 1 番めから使い、使えないときや残りが少ないときに、次を使います。",
  },
  {
    order: "rotate",
    label: "交互",
    note: "最後に使ったのがいちばん古い Claude のアカウントから使います。アカウントの名前を登録していない起動用 API は、1 つずつ別のアカウントとして数えます。",
  },
] as const satisfies readonly Record<"order" | "label" | "note", string>[];

export const portUseWord = (order: PortUse): string =>
  PORT_USES.find((use) => use.order === order)?.label ?? "残りの多い順";

/** その人の回で使う使い方。choices が無い（まだ読めていない）間は、既定で動いているとも言えないので null */
export const portUseOf = (
  login: string,
  choices: PortOrderChoices | undefined,
  shared: PortUse | null,
): PortUse | null =>
  choices === undefined
    ? null
    : (choices.find((choice) => choice.login === login)?.order ?? shared);

export type FiredKind = "refine" | "implement";

/**
 * 1 人の、1 つのリポジトリの起動用 API から、その仕事で試すものを順に返す。
 * 本体の Worker の candidatePorts と同じ決まり（test/core/port-order.test.ts が突き合わせる）
 */
export const portsFor = <P extends Pick<Port, "kind" | "slot" | "current">>(
  own: readonly P[],
  kind: FiredKind,
): P[] => {
  const usable = own.filter((port) => port.current).toSorted((a, b) => a.slot - b.slot);
  return [...usable.filter((p) => p.kind === kind), ...usable.filter((p) => p.kind === "")];
};

/** 登録した人ごとに分ける。人の順（最初に出てくる順）も、1 人の中の順も、渡された順のまま */
export const byLogin = (ports: readonly Port[]): { login: string; own: Port[] }[] =>
  [...new Set(ports.map((port) => port.login))].map((login) => ({
    login,
    own: ports.filter((port) => port.login === login),
  }));

/**
 * 1 人の、同じ仕事のものを、交互に使う単位（Claude のアカウント）ごとに分ける。
 * 本体の Worker の portAccounts と同じ数え方（大文字と小文字は区別せず、名前が無ければ 1 つずつ別。test/core/port-order.test.ts が突き合わせる）
 */
export const byAccount = <P extends Pick<Port, "label" | "slot">>(group: readonly P[]): P[][] => [
  ...Map.groupBy(group, ({ label, slot }) => (label === "" ? slot : label.toLowerCase())).values(),
];

const sameWork = (a: Port, b: Port): boolean =>
  a.repository === b.repository && a.login === b.login && a.kind === b.kind;

/**
 * 何番めかを出すか。1 番めだけなら、番号は読む物を増やすだけなので出さない。
 * 2 番め以降は、1 つだけ残っていても出す（登録し直すときに、空いている番が分かるように）
 */
export const isNumbered = (port: Port, ports: readonly Port[]): boolean =>
  port.slot > 0 || ports.filter((other) => sameWork(port, other)).length > 1;
