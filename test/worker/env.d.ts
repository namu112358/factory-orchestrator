// テストだけの結び付き（vitest.config.ts の miniflare.bindings）
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    MIGRATION_DB: D1Database;
    ROUTINE_FIRE_TOKEN: string;
  }
}
