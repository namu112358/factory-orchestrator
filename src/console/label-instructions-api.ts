import {
  type InstructionsChange,
  MAX_INSTRUCTIONS,
  parseInstructionsChange,
} from "./core/label-instructions.ts";
import { isAdmin } from "./core/ports-input.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";
import { visible } from "./view.ts";

/**
 * ラベル付けの追加の指示を、リポジトリごとに読み書きする（docs/design/console.md の「ラベル付けの指示」）。
 * 見るのは、そのリポジトリを GitHub で見られる人、直すのは、管理する人（CONSOLE_ADMINS）だけ
 */
const HISTORY = 10;

type Version = {
  id: number;
  repository: string;
  instructions: string;
  changed_by: string;
  changed_at: number;
};

async function watched(env: PortsEnv, who: Session, account: string): Promise<string[]> {
  const found = await env.DB.prepare(
    `SELECT r.repository FROM repositories r
     WHERE lower(r.repository) LIKE ?1 AND ${visible("r.repository", { id: "?2", account: "?3" })}
     ORDER BY r.repository`,
  )
    .bind(`${account}/%`, who.view, account)
    .all<{ repository: string }>();
  return found.results.map((r) => r.repository);
}

async function versionsOf(env: PortsEnv, repositories: readonly string[]): Promise<Version[]> {
  const found = await env.DB.prepare(
    `SELECT i.id, i.repository, i.instructions, i.changed_by, i.changed_at
     FROM json_each(?1) asked CROSS JOIN label_instructions i
       ON i.repository = asked.value AND i.id IN (
         SELECT id FROM label_instructions WHERE repository = asked.value ORDER BY id DESC LIMIT ?2)
     ORDER BY i.id DESC`,
  )
    .bind(JSON.stringify(repositories.map((r) => r.toLowerCase())), HISTORY)
    .all<Version>();
  return found.results;
}

export const listLabelInstructions = (
  env: PortsEnv,
  who: Session,
  account: string,
): Promise<ApiAnswer> =>
  whenReady(async () => {
    const repositories = await watched(env, who, account);
    const versions = await versionsOf(env, repositories);
    return {
      status: 200,
      body: {
        admin: isAdmin(env.CONSOLE_ADMINS, who.login),
        repositories: repositories.map((repository) => ({
          repository,
          // 新しい順。先頭が、今使っているもの
          versions: versions
            .filter((version) => version.repository === repository.toLowerCase())
            .map(({ id, instructions, changed_by, changed_at }) => ({
              id,
              instructions,
              changed_by,
              changed_at,
            })),
        })),
      },
    };
  });

async function store(
  env: PortsEnv,
  who: Session,
  { change, now }: { change: InstructionsChange; now: number },
): Promise<ApiAnswer> {
  const done = await env.DB.prepare(
    `INSERT INTO label_instructions (repository, instructions, changed_by, changed_at)
     SELECT ?1, ?2, ?3, ?4
     WHERE (SELECT COALESCE(MAX(id), 0) FROM label_instructions WHERE repository = ?1) = ?5`,
  )
    .bind(
      change.repository.toLowerCase(),
      change.instructions,
      who.login.toLowerCase(),
      now,
      change.base,
    )
    .run();
  return done.meta.changes === 0
    ? refuse(409, "ほかの人が指示を直しました。書いた文を控えてから、読み直してください")
    : { status: 200, body: { saved: true } };
}

export async function changeLabelInstructions(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return refuse(403, "ラベル付けの指示を直せるのは、管理する人だけです");
  }
  const change = parseInstructionsChange(given.body);
  if (change === null) {
    return refuse(400, `指示の形が合いません（${MAX_INSTRUCTIONS} 文字まで）`);
  }
  return await whenReady(async () => {
    const repositories = await watched(env, who, account);
    const known = repositories.some((r) => r.toLowerCase() === change.repository.toLowerCase());
    return known
      ? store(env, who, { change, now: given.now })
      : refuse(400, "本体の Worker が見ていないリポジトリです");
  });
}
