import type { Port } from "./api.ts";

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
