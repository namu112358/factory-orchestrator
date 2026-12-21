/** Fallow Cloud の実行時カバレッジを送るかの決め方（docs/runbooks/fallow.md）。送るのは src/telemetry/coverage.ts */

/** 配りのワークフローの FALLOW_PROJECT_ID と同じ（inventory・source map・配りの登録と揃える。test/core/deploy-workflow.test.ts） */
export const COVERAGE_PROJECT_ID = "namu112358/factory-orchestrator";

type CoverageConfig = {
  apiKey: string;
  endpoint: "https://api.fallow.cloud";
  projectId: string;
  commitSha: string;
  coverageOrigin: "production";
  runtimeSurface: "worker";
};

export type CoverageVars = {
  BEACON_API_KEY?: unknown;
  GIT_SHA?: unknown;
};

/** inventory などと同じ commit に揃えるため、配りが入れる 40 桁の SHA だけを受ける */
const FULL_SHA = /^[0-9a-f]{40}$/u;

/**
 * 鍵が無い・SHA が 40 桁でない・計数付きで配っていない（`globalThis.__coverage__` が無い）ときは null（送らない）。
 * 計数付きでないまま beacon を動かすと、isolate ごとに「計数が無い」誤りを出すため
 */
export function coverageConfigOf(vars: CoverageVars, instrumented: boolean): CoverageConfig | null {
  const key = typeof vars.BEACON_API_KEY === "string" ? vars.BEACON_API_KEY.trim() : "";
  const sha = typeof vars.GIT_SHA === "string" ? vars.GIT_SHA : "";
  if (key === "" || !FULL_SHA.test(sha) || !instrumented) return null;
  return {
    apiKey: key,
    endpoint: "https://api.fallow.cloud",
    projectId: COVERAGE_PROJECT_ID,
    commitSha: sha,
    coverageOrigin: "production",
    runtimeSurface: "worker",
  };
}

/** beacon のカバレッジの既定（isolate の最初はすぐ、後は前に送ってから 15 秒より空ける）に揃える */
const ROUTE_FLUSH_INTERVAL_MS = 15_000;

/** ルートの数を送るか。lastFlushedAt は前に送った時刻（この isolate でまだ送っていなければ null） */
export function shouldFlushRoutes(lastFlushedAt: number | null, now: number): boolean {
  return lastFlushedAt === null || now - lastFlushedAt > ROUTE_FLUSH_INTERVAL_MS;
}
