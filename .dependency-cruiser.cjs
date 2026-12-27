// モジュールの向き（Epic #379 の構成 C）。pnpm run lint が depcruise src で流す。
// dependency-cruiser は TypeScript 7.0 の API を使えないので、tsConfig・tsPreCompilationDeps（どちらも TypeScript で読む）は
// 使わず swc で読む。swc は TypeScript のままの import を読み、`import type` と型だけの名前の import を type-only と見分ける。
// import は拡張子まで書くので（allowImportingTsExtensions）、道は tsconfig.json の paths なしで解ける。

/** 共有の部品。ほかのモジュールの director（contract.ts も）を読まない */
const SHARED = ["flow", "repository", "github", "d1"];

/** モジュールごとの読んでよい先（自分は除く）。機能から director は、規則 director-contract-only で contract.ts だけに絞る */
const ALLOWED = {
  flow: [],
  repository: ["flow"],
  github: ["flow", "repository"],
  d1: ["flow", "repository"],
  ingest: [...SHARED],
  dispatch: [...SHARED, "ingest"],
  slack: [...SHARED, "dispatch"],
  reconcile: [...SHARED, "slack"],
  telemetry: [...SHARED, "ingest", "dispatch"],
  // 管理画面の Worker（本体の Worker とは別に配る）。オーケストレーターと同じ暗号で口を書くので、dispatch の暗号だけを読む
  console: [...SHARED, "dispatch"],
};

/**
 * モジュールごとの、ほかのモジュールから読んでよい殻（core/ の外）のファイル。束ねた index.ts を足さず、名指しで固定する。
 * 読まれる殻がこれ以上増えないようにするため、glob で広げない。director は規則 director-contract-only が受け持つ
 */
const EXPOSED = {
  flow: ["guides.ts"],
  repository: ["label-instructions.ts", "naming.ts", "registry.ts", "repository.ts", "scope.ts"],
  github: [
    "api.ts",
    "client.ts",
    "observe.ts",
    "pull-ledger.ts",
    "pull-verdict.ts",
    "read-token.ts",
    "reader.ts",
    "reviewer-permissions.ts",
    "writer.ts",
  ],
  d1: ["d1-health.ts", "d1-usage.ts", "run-column.ts", "sql-meter.ts", "throttle-gate.ts"],
  ingest: ["forward.ts", "ingest.ts", "rejection.ts"],
  dispatch: [
    "account-rest-store.ts",
    "claim-store.ts",
    "claude.ts",
    "dispatch.ts",
    "fire-flow.ts",
    "fire-store.ts",
    "label-store.ts",
    "owner-store.ts",
    "port-crypto.ts",
    "ports.ts",
  ],
  slack: ["human-entries.ts", "slack.ts"],
  reconcile: ["catch-up-store.ts"],
  telemetry: ["axiom-counts.ts", "coverage.ts"],
  console: [],
};

const escape = (text) => text.replaceAll(".", String.raw`\.`);

const exposure = Object.entries(EXPOSED).map(([module, files]) => ({
  name: "module-exposed-only",
  comment: `${module} の外（src/index.ts を除く）は、${module} を core/ と ${files.join("・") || "（なし）"} からだけ読む`,
  severity: "error",
  from: { path: "^src/", pathNot: [`^src/${module}/`, String.raw`^src/index\.ts$`] },
  to: {
    path: `^src/${module}/`,
    pathNot: [`^src/${module}/core/`, ...files.map((file) => `^src/${module}/${escape(file)}$`)],
  },
}));

const others = (module, allowed) => {
  const keep = [module, ...allowed, ...(SHARED.includes(module) ? [] : ["director"])];
  return `^src/(?!(?:${keep.join("|")})/)[^/]+/`;
};

const direction = Object.entries(ALLOWED).map(([module, allowed]) => ({
  name: "module-direction",
  comment: `${module} が読んでよい先は ${allowed.join("・") || "なし"}（構成 C の向きの表）`,
  severity: "error",
  from: { path: `^src/${module}/` },
  to: { path: others(module, allowed) },
}));

module.exports = {
  forbidden: [
    {
      name: "no-circular",
      comment: "循環を禁じる（型だけの import も含める）",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "core-pure",
      comment:
        "src/<モジュール>/core/ は core/ の外の殻を読まない（ほかのモジュールの core/ は読んでよい）",
      severity: "error",
      from: { path: "^src/[^/]+/core/" },
      to: { path: "^src/", pathNot: "^src/[^/]+/core/" },
    },
    {
      name: "core-no-platform",
      comment: "src/<モジュール>/core/ は Cloudflare と Node の組み込みを読まない",
      severity: "error",
      from: { path: "^src/[^/]+/core/" },
      to: { path: "^cloudflare:" },
    },
    {
      name: "core-no-platform",
      comment: "src/<モジュール>/core/ は Cloudflare と Node の組み込みを読まない",
      severity: "error",
      from: { path: "^src/[^/]+/core/" },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "director-contract-only",
      comment: "director の外（src/index.ts を除く）は、director を contract.ts からだけ読む",
      severity: "error",
      from: { path: "^src/", pathNot: ["^src/director/", String.raw`^src/index\.ts$`] },
      to: { path: "^src/director/", pathNot: String.raw`^src/director/contract\.ts$` },
    },
    ...direction,
    ...exposure,
    {
      name: "no-index-import",
      comment: "Worker の入り口（src/index.ts）を読まない",
      severity: "error",
      from: {},
      to: { path: String.raw`^src/index\.ts$` },
    },
    {
      name: "no-orphans",
      comment: "どこからも読まれず、入り口でもないファイルを禁じる",
      severity: "error",
      // migrations.ts は test/core/migrations.test.ts だけが読む（migrations/ の実際の一覧を検査する。depcruise は src だけを見る）
      from: {
        orphan: true,
        pathNot: [
          String.raw`^src/index\.ts$`,
          String.raw`^src/console/worker\.ts$`,
          String.raw`\.d\.ts$`,
          String.raw`^src/d1/core/migrations\.ts$`,
        ],
      },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    parser: "swc",
    enhancedResolveOptions: {
      extensions: [".ts", ".js"],
      conditionNames: ["import", "require", "node", "default", "types"],
    },
  },
};
