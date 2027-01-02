import { cappedLimit, type OwnerLimit, ownerLimitOf } from "../dispatch/core/owner-limits.ts";
import type { SlotKind } from "../dispatch/core/slot.ts";
import {
  LIMIT_MALFORMED,
  limitsOf,
  type OwnLimitChange,
  parseOwnLimitChange,
} from "./core/limits.ts";
import { readLimits } from "./limits-api.ts";
import { type ApiAnswer, hasPort, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { rowNamed, whenReady } from "./settings-store.ts";
import { visible } from "./view.ts";

/**
 * 同時に進める Issue の数を、ログインした人が自分の分だけ選ぶ（docs/design/console.md の「自分の数を選ぶ」）。
 * ほかの人の数は、だれも書けない
 */
type Chosen = Record<SlotKind, number | null>;

type Repository = Awaited<ReturnType<typeof readLimits>>["rows"][number];

/** 本体の Worker が使う数（選んでいない種類は null）。リポジトリの数がまだ分からなければ、選んだ数のまま出す */
function chosenBy(own: readonly OwnerLimit[], repository: Chosen): Chosen {
  const pick = (kind: SlotKind): number | null => {
    const mine = own.find((o) => o.kind === kind);
    return mine === undefined ? null : cappedLimit(mine, repository[kind] ?? mine.max);
  };
  return {
    implement: pick("implement"),
    "refine-scope": pick("refine-scope"),
    "refine-priority": pick("refine-priority"),
  };
}

async function read(env: PortsEnv, who: Session, account: string) {
  const [{ rows, base }, registered, found] = await Promise.all([
    readLimits(env, who, account),
    hasPort(env, account, who.login.toLowerCase()),
    env.DB.prepare(
      `SELECT repository, login, kind, max_issues, EXISTS (SELECT 1 FROM fire_ports p
         WHERE p.account = ?1 AND p.login = owner_limits.login) AS registered
       FROM owner_limits WHERE repository LIKE ?2 AND login = ?3
         AND ${visible("repository", { id: "?4", account: "?1" })}`,
    )
      .bind(account, `${account}/%`, who.login.toLowerCase(), who.view)
      .all<{ repository: string }>(),
  ]);
  const limits = (row: Repository): Chosen => limitsOf(row.settings, base).limits;
  return { rows, registered, limits, own: found.results };
}

export const listOwnLimits = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  whenReady(async () => {
    const { rows, registered, limits, own } = await read(env, who, account);
    const repositories = rows.map((row) => {
      const mine = own.filter((o) => o.repository === row.repository.toLowerCase());
      return {
        repository: row.repository,
        limits: chosenBy(mine.flatMap(ownerLimitOf), limits(row)),
      };
    });
    return { status: 200, body: { registered, repositories } };
  });

async function store(
  env: PortsEnv,
  who: Session,
  { repository, kind, limit }: OwnLimitChange,
  now: number,
): Promise<void> {
  const place = [repository.toLowerCase(), who.login.toLowerCase(), kind];
  const statement =
    limit === null
      ? env.DB.prepare(
          "DELETE FROM owner_limits WHERE repository = ? AND login = ? AND kind = ?",
        ).bind(...place)
      : env.DB.prepare(
          `INSERT INTO owner_limits (repository, login, kind, max_issues, updated_at)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT (repository, login, kind) DO UPDATE SET
             max_issues = excluded.max_issues, updated_at = excluded.updated_at`,
        ).bind(...place, limit, now);
  await statement.run();
}

/** もう頼んだ数になっていれば、画面の数が古くても断らない（返事だけが失われた後の送り直し） */
const stale = (now: OwnLimitChange["shown"], { limit, shown }: OwnLimitChange): boolean =>
  now.own !== limit && (now.own !== shown.own || now.shared !== shown.shared);

export async function changeOwnLimit(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> {
  const asked = parseOwnLimitChange(given.body);
  if (asked === null) return refuse(400, LIMIT_MALFORMED);
  return await whenReady(async () => {
    const { rows, registered, limits, own } = await read(env, who, account);
    const row = rowNamed(rows, asked.repository);
    if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
    const most = limits(row)[asked.kind];
    if (!registered && asked.limit !== null && (most === null || asked.limit > most)) {
      return refuse(403, "リポジトリの数より多くするには、先に自分の起動用 API を登録してください");
    }
    const mine = own.filter((o) => o.repository === row.repository.toLowerCase());
    const chosen = chosenBy(mine.flatMap(ownerLimitOf), limits(row));
    if (stale({ own: chosen[asked.kind], shared: most }, asked)) {
      return refuse(409, "画面の数が、今の数と違います。読み直してください");
    }
    await store(env, who, asked, given.now);
    return { status: 200, body: { changed: true, limit: asked.limit } };
  });
}
