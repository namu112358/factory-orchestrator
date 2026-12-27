import { repositoryOf } from "./repository.ts";

const missingTable = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("no such table");

/** 管理画面で書いた、見立ての追加の指示（docs/design/console.md の「ラベル付けの指示」）。無ければ空文字 */
export async function labelInstructionsOf(env: {
  DB: D1Database;
  GITHUB_REPOSITORY?: string;
}): Promise<string> {
  try {
    const row = await env.DB.prepare(
      "SELECT instructions FROM label_instructions WHERE repository = ? ORDER BY id DESC LIMIT 1",
    )
      .bind(repositoryOf(env).toLowerCase())
      .first<{ instructions: string }>();
    return row?.instructions ?? "";
  } catch (error) {
    if (missingTable(error)) return "";
    throw error;
  }
}
