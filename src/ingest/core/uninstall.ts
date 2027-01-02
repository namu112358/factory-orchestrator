/**
 * App のインストールを消してよいかを決める（docs/design/repositories.md の「App のインストール」）。
 * 消すと、相手が入れ直すまで戻らないので、よそのアカウントのものと言い切れないものは残す
 */
import * as v from "valibot";

import { limitOf } from "../../flow/core/limits.ts";

const Id = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const Login = v.pipe(v.string(), v.nonEmpty(), v.toLowerCase());

const Account = v.object({ id: Id, login: Login });
const Installation = v.object({ id: Id, account: Account });

export type Installed = v.InferOutput<typeof Installation>;

/** appOwnerId: 今読んだ App の持ち主の ID。logins: 環境変数で指した、Worker のアカウントの名前（小文字） */
export type Keepers = { appOwnerId: number; logins: ReadonlySet<string> };

/** 1 回の毎時の仕事で消す数の上限 */
const UNINSTALLS_PER_RUN = limitOf("uninstalls-per-run");

const HOUR_MS = 60 * 60_000;

/** `GET /app/installations` の 1 件。ID かアカウントの ID・名前を読めなければ null */
export function installedOf(json: unknown): Installed | null {
  const read = v.safeParse(Installation, json);
  return read.success ? read.output : null;
}

const Created = v.object({ action: v.literal("created"), installation: v.unknown() });

/** App が入った出来事なら、そのインストール。ほかの出来事と、ID か名前を読めないものは null */
export function createdInstallOf(event: string, payload: unknown): Installed | null {
  const read = v.safeParse(Created, payload);
  return event === "installation" && read.success ? installedOf(read.output.installation) : null;
}

/** `GET /app` の答えから、App の持ち主の ID を読む。名前の無い持ち主（Enterprise）は、その組織を見分けられないので null */
export function appOwnerIdOf(json: unknown): number | null {
  const read = v.safeParse(v.object({ owner: Account }), json);
  return read.success ? read.output.owner.id : null;
}

/** App の持ち主は、名前を変えても替わらない ID で比べる。環境変数には名前しか無い */
export const isRemovable = ({ account }: Installed, keepers: Keepers): boolean =>
  account.id !== keepers.appOwnerId && !keepers.logins.has(account.login);

/**
 * この回に消すもの。始まりを毎時ずらして一巡させる（いつも先頭から選ぶと、消せないものが並んだときに後ろへ進まない）
 */
export function pickRemovals(
  installed: readonly Installed[],
  keepers: Keepers,
  now: number,
): Installed[] {
  const removable = installed
    .filter((one) => isRemovable(one, keepers))
    .toSorted((a, b) => a.id - b.id);
  if (removable.length === 0) return [];
  const start = (Math.floor(now / HOUR_MS) * UNINSTALLS_PER_RUN) % removable.length;
  return [...removable.slice(start), ...removable.slice(0, start)].slice(0, UNINSTALLS_PER_RUN);
}
