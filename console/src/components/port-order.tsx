import type { Port } from "../lib/api.ts";
import type { PortUse } from "../lib/port-order-api.ts";
import { byAccount, byLogin, type FiredKind, isNumbered, portsFor } from "../lib/port-order.ts";
import { KIND_WORDS } from "../lib/words.ts";

const ROWS: readonly (readonly [FiredKind, string])[] = [
  ["refine", "リファインメント"],
  ["implement", "実装・直しなど"],
];

/** 同じアカウントの、同じ仕事のものは、1 つの名前にまとめる */
function nameOf(same: readonly Port[], all: readonly Port[]): string {
  const [port] = same;
  if (port === undefined) return "";
  const { label, login, kind } = port;
  const numbers = same.filter((one) => isNumbered(one, all)).map(({ slot }) => `${slot + 1} 番め`);
  const number = numbers.length === 0 ? "" : `・${numbers.join(" → ")}`;
  return `${label === "" ? login : label}（${KIND_WORDS[kind] ?? kind}${number}）`;
}

/** 同じ組に 2 つ以上あるときの、つなぎ方 */
const JOINS: Record<PortUse | "unknown", (names: readonly string[]) => string> = {
  first: (names) => names.join(" → "),
  rotate: (names) => `${names.join("と ")}を交互に使う`,
  "most-room": (names) => `${names.join("と ")}のうち残りの多いもの`,
  unknown: (names) => `${names.join("と ")}（どれが先かは分かりません）`,
};

/** 仕事を指定したものが先・フォールバックが後なのは、どの使い方でも同じ */
function orderText(ports: readonly Port[], all: readonly Port[], order: PortUse | null): string {
  if (ports.length === 0) return "使える起動用 API がありません";
  const split = order === "rotate" ? byAccount : (group: readonly Port[]) => group.map((p) => [p]);
  return [ports.filter(({ kind }) => kind !== ""), ports.filter(({ kind }) => kind === "")]
    .filter((group) => group.length > 0)
    .map((group) => split(group).map((same) => nameOf(same, all)))
    .map((names) => (names.length === 1 ? names.join("") : JOINS[order ?? "unknown"](names)))
    .join(" → ");
}

/** どの仕事も、その仕事に登録した 1 つだけを使うなら、一覧で分かるので順を出さない */
const isPlain = (own: readonly Port[]): boolean =>
  ROWS.every(([kind]) => {
    const [first, ...rest] = portsFor(own, kind);
    return first?.kind === kind && rest.length === 0;
  });

type Props = Readonly<{
  ports: readonly Port[];
  /** その人の、今の使い方。null は、分からない */
  orderOf: (login: string) => PortUse | null;
}>;

/** 仕事ごとに、どの起動用 API から使うか。1 つしか無い人は、迷わないので出さない */
export function PortOrder({ ports, orderOf }: Props) {
  const people = byLogin(ports);
  const shown = people.filter(({ own }) => own.length > 1 && !isPlain(own));
  return shown.map(({ login, own }) => (
    <section
      key={login}
      className="grid gap-1 px-4 text-xs"
      aria-label={`${login} の起動用 API を使う順`}
    >
      <h4 className="font-medium">使う順{people.length > 1 && `（${login}）`}</h4>
      <dl className="grid gap-1 wrap-anywhere">
        {ROWS.map(([kind, word]) => (
          <div key={kind} className="flex flex-wrap gap-x-4">
            <dt className="w-24 shrink-0 text-muted-foreground">{word}</dt>
            <dd>{orderText(portsFor(own, kind), own, orderOf(login))}</dd>
          </div>
        ))}
      </dl>
    </section>
  ));
}
