import type { Port } from "../lib/api.ts";
import { type FiredKind, isNumbered, portsFor } from "../lib/port-order.ts";
import { KIND_WORDS } from "../lib/words.ts";

type Row = readonly [kind: FiredKind, word: string];

/** 「小さい Issue の実装」と「直し」は、登録が無ければ「実装」と同じ順なので、登録した人にだけ出す */
function rowsOf(own: readonly Port[]): Row[] {
  const has = (kind: FiredKind) => own.some((port) => port.kind === kind);
  return [
    ["refine", "リファインメント"],
    ...(has("implement-small") ? [["implement-small", "小さい Issue の実装"] as const] : []),
    ["implement", has("fix") ? "実装など" : "実装・直しなど"],
    ...(has("fix") ? [["fix", "直し"] as const] : []),
  ];
}

const nameOf = (port: Port, ports: readonly Port[]): string => {
  const { label, login, kind, slot } = port;
  const number = isNumbered(port, ports) ? `・${slot + 1} 番め` : "";
  return `${label === "" ? login : label}（${KIND_WORDS[kind] ?? kind}${number}）`;
};

function orderText(ports: readonly Port[], all: readonly Port[]): string {
  if (ports.length === 0) return "使える起動用 API がありません";
  return ports.map((port) => nameOf(port, all)).join(" → ");
}

/** どの仕事も、その仕事に登録した 1 つだけを使うなら、一覧で分かるので順を出さない */
const isPlain = (own: readonly Port[]): boolean =>
  rowsOf(own).every(([kind]) => {
    const [first, ...rest] = portsFor(own, kind);
    return first?.kind === kind && rest.length === 0;
  });

/** 仕事ごとに、どの起動用 API から使うか。1 つしか無い人は、迷わないので出さない */
export function PortOrder({ ports }: Readonly<{ ports: readonly Port[] }>) {
  const logins = [...new Set(ports.map((port) => port.login))];
  const people = logins
    .map((login) => ({ login, own: ports.filter((port) => port.login === login) }))
    .filter(({ own }) => own.length > 1 && !isPlain(own));
  return people.map(({ login, own }) => (
    <section
      key={login}
      className="grid gap-1 px-4 text-xs"
      aria-label={`${login} の起動用 API を使う順`}
    >
      <h4 className="font-medium">使う順{logins.length > 1 && `（${login}）`}</h4>
      <dl className="grid gap-1 wrap-anywhere">
        {rowsOf(own).map(([kind, word]) => (
          <div key={kind} className="flex flex-wrap gap-x-4">
            <dt className="w-32 shrink-0 text-muted-foreground">{word}</dt>
            <dd>{orderText(portsFor(own, kind), own)}</dd>
          </div>
        ))}
      </dl>
    </section>
  ));
}
