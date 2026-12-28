import type { Port } from "./api.ts";

export type FiredKind = "refine" | "implement" | "implement-small" | "fix";

/** 仕事ごとの、試す種類の順 */
const CHAINS: Readonly<Record<FiredKind, readonly string[]>> = {
  refine: ["refine", ""],
  implement: ["implement", ""],
  "implement-small": ["implement-small", "implement", ""],
  fix: ["fix", "implement", ""],
};

/**
 * 1 人の、1 つのリポジトリの起動用 API から、その仕事で試すものを順に返す。
 * 本体の Worker の candidatePorts と同じ決まり（test/core/port-order.test.ts が突き合わせる）
 */
export const portsFor = <P extends Pick<Port, "kind" | "slot" | "current">>(
  own: readonly P[],
  kind: FiredKind,
): P[] => {
  const usable = own.filter((port) => port.current).toSorted((a, b) => a.slot - b.slot);
  return CHAINS[kind].flatMap((k) => usable.filter((port) => port.kind === k));
};

const sameWork = (a: Port, b: Port): boolean =>
  a.repository === b.repository && a.login === b.login && a.kind === b.kind;

/**
 * 何番めかを出すか。1 番めだけなら、番号は読む物を増やすだけなので出さない。
 * 2 番め以降は、1 つだけ残っていても出す（登録し直すときに、空いている番が分かるように）
 */
export const isNumbered = (port: Port, ports: readonly Port[]): boolean =>
  port.slot > 0 || ports.filter((other) => sameWork(port, other)).length > 1;
