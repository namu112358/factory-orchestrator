import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { portsFor } from "../../console/src/lib/port-order.ts";
import { PORT_KINDS } from "../../src/dispatch/core/port-shapes.ts";
import { candidatePorts, parsePortBook, type PortKind } from "../../src/dispatch/core/ports.ts";

type Row = { kind: "" | PortKind; slot: number; current: boolean };

const KINDS = ["", "refine", "implement", "implement-small", "fix"] as const;

/** それぞれの種類に、それぞれ「無し・使える 1 つ・使える 2 つ・開けない 1 つ」を置いた、すべての組 */
const CHOICES: readonly (readonly Omit<Row, "kind">[])[] = [
  [],
  [{ slot: 0, current: true }],
  [
    { slot: 2, current: true },
    { slot: 0, current: true },
  ],
  [{ slot: 0, current: false }],
];
const rowsOf = (kind: Row["kind"]): Row[][] =>
  CHOICES.map((rows) => rows.map((row) => ({ ...row, kind })));
const SETS: Row[][] = KINDS.map(rowsOf).reduce((sets, choices) =>
  sets.flatMap((set) => choices.map((rows) => [...set, ...rows])),
);

function workerOrder(rows: readonly Row[], kind: PortKind): string[] {
  const ports = rows
    .filter((row) => row.current)
    .map(({ kind: k, slot }) => ({
      kind: k === "" ? null : k,
      slot,
      url: `https://fire.example/${k}/${slot}`,
      token: "test-token",
    }));
  const broken = rows.filter((row) => !row.current).length;
  const { book } = parsePortBook({ people: [], stored: [{ login: "dev-a", ports, broken }] });
  const small = kind === "implement-small";
  return candidatePorts("dev-a", small ? "implement" : kind, book, small);
}

const portName = ({ kind, slot }: Row): string =>
  `login:dev-a${kind === "" ? "" : `/${kind}`}${slot === 0 ? "" : `#${slot + 1}`}`;

describe("管理画面に出す、起動用 API を使う順", () => {
  it("どの組でも、本体の Worker が試す順と同じ", () => {
    for (const rows of SETS) {
      for (const kind of PORT_KINDS) {
        assert.deepEqual(portsFor(rows, kind).map(portName), workerOrder(rows, kind));
      }
    }
  });
});
