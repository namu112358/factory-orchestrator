// モジュールの向き（Epic #379 の構成 C）。npm run lint が depcruise src で流す。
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
};

// 向きに逆らう型だけの import。いまある分だけを道の組で名指しする。E-3 で型の置き場を直したら、ここから消す。
// 値の import は例外にしない（同じ道の組でも、値を読んだら落ちる）。
const TYPE_ONLY_EXCEPTIONS = [
  ["src/flow/core/flow.ts", "src/director/core/label-of.ts"],
  ["src/flow/core/flow.ts", "src/director/core/plan.ts"],
  ["src/flow/core/flow.ts", "src/slack/core/slack.ts"],
  ["src/reconcile/reconcile.ts", "src/ingest/forward.ts"],
  ["src/slack/core/slack-action.ts", "src/director/core/label-of.ts"],
];

const escape = (path) => path.replaceAll(".", String.raw`\.`);

const asList = (paths) => [paths ?? []].flat();
const matches = (from, rule) =>
  asList(rule.from.path).every((path) => new RegExp(path).test(from)) &&
  !asList(rule.from.pathNot).some((path) => new RegExp(path).test(from));

/**
 * 規則を、名指しの例外の from のファイルとそれ以外に割る。例外の from からは、名指しの to を型だけで読むときだけ通す。
 * dependency-cruiser の規則は from と to を別々に絞るので、道の組の例外は規則を割って書く。
 */
function withTypeOnlyExceptions(rule) {
  const froms = [...new Set(TYPE_ONLY_EXCEPTIONS.map(([from]) => from))].filter((from) =>
    matches(from, rule),
  );
  const split = froms.flatMap((from) => {
    const tos = TYPE_ONLY_EXCEPTIONS.filter(([f]) => f === from).map(([, to]) => `^${escape(to)}$`);
    const only = { path: `^${escape(from)}$` };
    return [
      { ...rule, from: only, to: { ...rule.to, pathNot: [asList(rule.to.pathNot), tos].flat() } },
      // to の path は元の規則のままにし、名指しの to を値で読むときに落とす
      { ...rule, from: only, to: { ...rule.to, dependencyTypesNot: ["type-only"] } },
    ];
  });
  const pathNot = [asList(rule.from.pathNot), froms.map((from) => `^${escape(from)}$`)].flat();
  return [{ ...rule, from: { ...rule.from, pathNot } }, ...split];
}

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
      comment: "循環を禁じる（型だけの import の循環は E-3 で外すまで除く）",
      severity: "error",
      from: {},
      to: {
        circular: true,
        dependencyTypesNot: ["type-only"],
        viaOnly: { dependencyTypesNot: ["type-only"] },
      },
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
    ...withTypeOnlyExceptions({
      name: "director-contract-only",
      comment: "director の外（src/index.ts を除く）は、director を contract.ts からだけ読む",
      severity: "error",
      from: { path: "^src/", pathNot: ["^src/director/", String.raw`^src/index\.ts$`] },
      to: { path: "^src/director/", pathNot: String.raw`^src/director/contract\.ts$` },
    }),
    ...direction.flatMap(withTypeOnlyExceptions),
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
