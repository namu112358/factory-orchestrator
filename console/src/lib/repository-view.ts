import type { Modes, Port, Ports, Repository } from "./api.ts";

export type RepositoryView = {
  name: string;
  /** 動かし方。まだ読めていなければ undefined */
  repository: Repository | undefined;
  ports: readonly Port[];
  /** 自分のログイン名。起動用 API をまだ読めていなければ undefined */
  me: string | undefined;
  /** 自分の起動用 API が無いので、自分の Issue が起動されない */
  without: boolean;
};

/** アカウントは別に出ているので、持ち主の名前は省く */
export const shortName = (name: string): string => name.split("/").slice(1).join("/");

/** リポジトリごとの設定の答えから、1 つの分を取り出す */
export const rowOf = <Row extends { repository: string }>(
  all: { repositories: readonly Row[] } | undefined,
  name: string,
): Row | undefined => all?.repositories.find((row) => row.repository === name);

/** 起動用 API は小文字で、台帳は書いたままの名前で持つ */
const portsOf = (ports: readonly Port[], repository: string): Port[] =>
  ports.filter((port) => port.repository.toLowerCase() === repository.toLowerCase());

/** 片方しか読めていなくても、読めた分で並べる。どちらも読めていなければ undefined */
export function viewsOf(
  ports: Ports | undefined,
  modes: Modes | undefined,
): RepositoryView[] | undefined {
  const names = modes?.repositories.map((r) => r.repository) ?? ports?.repositories;
  return names?.map((name) => ({
    name,
    repository: modes?.repositories.find((r) => r.repository === name),
    ports: portsOf(ports?.ports ?? [], name),
    me: ports?.login,
    without: ports?.without.includes(name) === true,
  }));
}
