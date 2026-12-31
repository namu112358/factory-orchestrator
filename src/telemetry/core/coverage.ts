import { SOURCE_REPOSITORY } from "../../repository/core/source-repository.ts";

/** Fallow Cloud の実行時カバレッジを送るかの決め方（docs/runbooks/fallow.md）。送るのは src/telemetry/coverage.ts */

/** 配りのワークフローの FALLOW_PROJECT_ID と同じ（inventory・source map・配りの登録と揃える。test/core/deploy-workflow.test.ts） */
export const COVERAGE_PROJECT_ID = SOURCE_REPOSITORY;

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
  BUNDLED_PACKAGES?: unknown;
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

/** npm のパッケージの名前（scope 付きも） */
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;

/** beacon の `dependencies` の 1 行。束ねた Worker では呼び出しの数を取れないので、読まれたことだけを 0 回で表す */
type LoadedPackage = { name: string; calls: 0; functionsCalled: 0 };

/**
 * 配りが入れる一覧（カンマ区切り。scripts/bundled-packages.ts）を、beacon の `dependencies` の形にする。
 * 一覧が無い・名前が 1 つも読めないときは null（付けない）。空の一覧を送ると、Fallow Cloud は
 * 「測ったが、どれも読まれていない」と読むため
 */
export function loadedPackagesOf(value: unknown): LoadedPackage[] | null {
  if (typeof value !== "string") return null;
  const names = value.split(",").filter((name) => PACKAGE_NAME.test(name));
  if (names.length === 0) return null;
  return [...new Set(names)].map((name) => ({ name, calls: 0, functionsCalled: 0 }));
}
