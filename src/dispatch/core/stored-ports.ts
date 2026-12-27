import * as v from "valibot";

import { byCodeUnit } from "../../flow/core/order.ts";
import { login, loginKey } from "../../flow/core/person.ts";
import {
  accountSchema,
  PORT_KINDS,
  type PortKind,
  type PortSet,
  type PortSlot,
  routinePort,
  unusable,
} from "./port-shapes.ts";

/**
 * D1 に登録した口（開けた後）を、環境変数に重ねて運ぶ名前（src/dispatch/stored-ports.ts が重ねる）。口の帳面は、関門と起動の
 * たびに、待たずに読むので、D1 と復号は先に済ませて、環境変数と同じ道で渡す
 */
export const STORED_PORTS = "storedFirePorts";

/** D1 に登録した口の 1 つ（開けた後）。slot は試す順で、口の名前の番号になる。label は口の値の `account` と同じ */
export type StoredPort = {
  kind: PortKind | null;
  slot: number;
  url: string;
  token: string;
  label?: string;
};

/**
 * 1 人の、D1 に登録した口。ports は、帳面を作る相手のリポジトリの口だけ（ほかのリポジトリの口しか無い人は空）。
 * broken: そのリポジトリの口のうち、開けなかった数（鍵を替えた・行が壊れた）
 */
export type StoredPorts = { login: string; ports: readonly StoredPort[]; broken: number };

function storedSlot(
  port: StoredPort,
  label: string,
): { slot: PortSlot | null; problems: string[] } {
  const read = routinePort(port);
  if (read === null) return { slot: null, problems: [`${label}の形が合いません`] };
  const account = v.safeParse(accountSchema, { account: port.label });
  if (!account.success || account.output.account === undefined) {
    const problems =
      port.label === undefined ? [] : [`${label}の、Claude のアカウントの形が合いません`];
    return { slot: { index: port.slot, port: read }, problems };
  }
  return { slot: { index: port.slot, port: read, account: account.output.account }, problems: [] };
}

/** 種類ごとに、slot の順で上限まで使う */
function storedList(
  ports: readonly StoredPort[],
  what: string,
  limit: number,
): { slots: PortSlot[]; problems: string[] } {
  const slots: PortSlot[] = [];
  const problems: string[] = [];
  ports
    .toSorted((a, b) => a.slot - b.slot)
    .forEach((port, i) => {
      const label = `${what}の ${port.slot + 1} 番めの口`;
      const read =
        i >= limit
          ? { slot: null, problems: [`${label}は、上限（${limit}）を超えるので使いません`] }
          : storedSlot(port, label);
      problems.push(...read.problems);
      if (read.slot !== null) slots.push(read.slot);
    });
  return { slots, problems };
}

/**
 * 登録した口から、その人の口の並びを作る。開けない口は使わない（使える口が残らなければ、起動せずに人の番にする）。
 * そのリポジトリの口を登録していない人は、空の並び（既定の口にも、環境の値の口にも移らない）
 */
function storedSet(
  person: StoredPorts,
  what: string,
  limit: number,
): { set: PortSet; problems: string[] } {
  const problems: string[] = [];
  if (person.broken > 0) {
    problems.push(
      `${what}の口のうち ${person.broken} つを開けないので使いません（登録し直してください）`,
    );
  }
  const shared = storedList(
    person.ports.filter((p) => p.kind === null),
    what,
    limit,
  );
  problems.push(...shared.problems);
  const kinds: Partial<Record<PortKind, readonly PortSlot[]>> = {};
  for (const kind of PORT_KINDS) {
    const own = person.ports.filter((p) => p.kind === kind);
    if (own.length === 0) continue;
    const read = storedList(own, `${what}の ${kind} `, limit);
    problems.push(...read.problems);
    kinds[kind] = read.slots;
  }
  const set: PortSet = { shared: shared.slots, kinds };
  if (person.ports.length > 0 || person.broken > 0) problems.push(...unusable(set, what));
  return { set, problems };
}

export function storedPeople(
  stored: readonly StoredPorts[],
  limit: number,
): { people: [string, PortSet][]; problems: string[] } {
  const people: [string, PortSet][] = [];
  const problems: string[] = [];
  stored
    .toSorted((a, b) => byCodeUnit(a.login, b.login))
    .forEach((person, i) => {
      const what = `登録した口の ${i + 1} 人め（名前の順）`;
      const who = login(person.login);
      if (who === null) {
        problems.push(`${what}の名前の形が合いません`);
        return;
      }
      const read = storedSet(person, what, limit);
      problems.push(...read.problems);
      people.push([loginKey(who), read.set]);
    });
  return { people, problems };
}
