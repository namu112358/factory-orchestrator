import { factsOf } from "./ask-worker.ts";
import {
  parsePortOrderChange,
  PORT_ORDER_NAME,
  type PortOrderChange,
  portOrderOf,
} from "./core/port-order.ts";
import { readManaged } from "./managed-list.ts";
import { whenManaged } from "./managers.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { MALFORMED, rowNamed, settingRowsOf, whenReady, writeSetting } from "./settings-store.ts";

/**
 * 起動用 API の使い方（台帳の settings の FIRE_PORT_ORDER）を、リポジトリごとに選ぶ
 * （docs/design/console.md の「起動用 API の使い方を選ぶ」）。見るのは、そのリポジトリを GitHub で見られる人、
 * 変えるのは、全員の起動に効くので、管理する人（managers.ts）だけ
 */
export async function readOrders(env: PortsEnv, who: Session, account: string) {
  const [rows, facts] = await Promise.all([
    settingRowsOf(env, who, account),
    factsOf(env, account),
  ]);
  return { rows, base: facts?.fire_port_order ?? null };
}

export const listPortOrders = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  whenReady(async () => {
    const [{ rows, base }, manages] = await readManaged(env, who, account, readOrders);
    // 設定の中身は返さない（ここに要らない値が入っている）
    const repositories = rows.map(({ repository, settings }) => ({
      repository,
      admin: manages(repository),
      order: portOrderOf(settings, base).order,
    }));
    return { status: 200, body: { order: base, repositories } };
  });

/** 書かない理由（無ければ null）。もう頼んだ使い方を保存してあれば、画面が古くても断らない（返事だけが失われた後の送り直し） */
function refusal(
  { order: now, saved, malformed }: ReturnType<typeof portOrderOf>,
  { order, shown }: PortOrderChange,
): ApiAnswer | null {
  if (malformed) return MALFORMED;
  return saved === order || now === shown
    ? null
    : refuse(409, "画面の使い方が、今の使い方と違います。読み直してください");
}

async function change(
  env: PortsEnv,
  who: Session,
  account: string,
  { asked, now }: { asked: PortOrderChange; now: number },
): Promise<ApiAnswer> {
  const { repository, order } = asked;
  const { rows, base } = await readOrders(env, who, account);
  const row = rowNamed(rows, repository);
  if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const current = portOrderOf(row.settings, base);
  // 環境の値と同じでも書く。書かないと、環境の値が変わったときに、選んだ使い方まで変わる
  const changed = current.saved !== order;
  const setting = { row, name: PORT_ORDER_NAME, value: order, now };
  const refused = refusal(current, asked) ?? (changed ? await writeSetting(env, setting) : null);
  return refused ?? { status: 200, body: { changed, order } };
}

export const changePortOrder = (
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> =>
  whenManaged(env, who, account, {
    asked: parsePortOrderChange(given.body),
    malformed: "切り替えの中身の形が合いません",
    refused: "起動用 API の使い方を変えられるのは、管理する人だけです",
    run: (asked) => change(env, who, account, { asked, now: given.now }),
  });
