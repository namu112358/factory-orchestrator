import { parseD1Size } from "./core/d1-size.ts";
import { usageDay } from "./core/sql-usage.ts";

/** 今の大きさを読み、その日（UTC）の行を書き直す。読めない・書けないときは、行を変えずに投げる */
export async function recordD1Size(db: D1Database, now: number): Promise<void> {
  // first() は meta を返さない
  const { meta } = await db.prepare("SELECT 1").run();
  const size = parseD1Size(meta.size_after);
  if (size === null) throw new Error("D1 の応答に大きさ（meta.size_after）がありません");
  await db
    .prepare(
      `INSERT INTO d1_sizes (day, size, read_at) VALUES (?, ?, ?)
       ON CONFLICT (day) DO UPDATE SET size = excluded.size, read_at = excluded.read_at`,
    )
    .bind(usageDay(now), size, now)
    .run();
}
