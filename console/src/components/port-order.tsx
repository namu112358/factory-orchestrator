import type { Port } from "../lib/api.ts";
import { type FiredKind, portsFor } from "../lib/port-order.ts";
import { KIND_WORDS } from "../lib/words.ts";

const ROWS: readonly (readonly [FiredKind, string])[] = [
  ["refine", "リファインメント"],
  ["implement", "実装・直しなど"],
];

const nameOf = ({ label, login, kind, slot }: Port): string =>
  `${label === "" ? login : label}（${KIND_WORDS[kind] ?? kind}・${slot + 1} 番め）`;

function orderText(ports: readonly Port[]): string {
  if (ports.length === 0) return "使える起動用 API がありません";
  return ports.map(nameOf).join(" → ");
}

/** 仕事ごとに、どの起動用 API から使うか。1 つしか無い人は、迷わないので出さない */
export function PortOrder({ ports }: Readonly<{ ports: readonly Port[] }>) {
  const logins = [...new Set(ports.map((port) => port.login))];
  const people = logins
    .map((login) => ({ login, own: ports.filter((port) => port.login === login) }))
    .filter(({ own }) => own.length > 1);
  return people.map(({ login, own }) => (
    <section
      key={login}
      className="grid gap-1 rounded-lg bg-muted/50 px-4 py-3 text-sm"
      aria-label={`${login} の起動用 API を使う順`}
    >
      <h4 className="text-xs text-muted-foreground">使う順{logins.length > 1 && `（${login}）`}</h4>
      <dl className="grid gap-1.5 wrap-anywhere">
        {ROWS.map(([kind, word]) => (
          <div key={kind}>
            <dt className="text-xs text-muted-foreground">{word}</dt>
            <dd>{orderText(portsFor(own, kind))}</dd>
          </div>
        ))}
      </dl>
    </section>
  ));
}
