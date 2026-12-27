import { readFileSync } from "node:fs";

/**
 * GitHub Actions の注釈（`::error file=…::…`）。落ちた場所を、ログを開かなくても PR で読めるようにする。
 * 手元で流すときは、画面が読みにくくなるだけなので出さない。
 */
export interface Annotation {
  /** 検査と規則の名前 */
  title: string;
  message: string;
  path?: string;
  line?: number;
}

/** 書き方の決まり: https://docs.github.com/actions/reference/workflow-commands-for-github-actions */
const escapeData = (text: string): string =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

const escapeProperty = (text: string): string =>
  escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

export const annotationOf = ({ title, message, path, line }: Annotation): string => {
  const place = path === undefined ? [] : [`file=${escapeProperty(path)}`, `line=${line ?? 1}`];
  const properties = [...place, `title=${escapeProperty(title)}`].join(",");
  return `::error ${properties}::${escapeData(message)}`;
};

export const annotate = (annotations: readonly Annotation[]): void => {
  if (process.env.GITHUB_ACTIONS !== "true") return;
  for (const a of annotations) console.log(annotationOf(a));
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

const recordsIn = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

/** 場所を 1 つに決めない指摘（重複の写し・循環の辺・依存を読む側）が、場所の一覧を持つ欄 */
const PLACES = ["instances", "edges", "imported_from", "used_in", "locations"];

/** ファイルの名前だけを並べる指摘（再エクスポートの循環）と、場所を自分で持つ指摘 */
const filesOf = (found: Record<string, unknown>): Record<string, unknown>[] =>
  Array.isArray(found.files) && found.files.length > 0
    ? found.files.map((path: unknown) => ({ path }))
    : [found];

const NAMES = ["package_name", "binary_name", "export_name", "member_name", "name"];

/** どの場所が足した側かは分からないので、全部に出す。場所が無ければ、題と名前だけを出す */
const annotationsAt = (
  title: string,
  message: string,
  found: Record<string, unknown>,
): Annotation[] => {
  const listed = PLACES.flatMap((key) => recordsIn(found[key]));
  return (listed.length === 0 ? filesOf(found) : listed).map((at) => {
    const path = textOf(at.path) || textOf(at.file) || textOf(found.path);
    return {
      title,
      message,
      ...(path !== "" && { path, line: Number(at.line ?? at.start_line ?? 1) }),
    };
  });
};

const fallowFinding = (kind: string, found: Record<string, unknown>): Annotation[] => {
  const names = NAMES.map((key) => textOf(found[key])).filter((text) => text !== "");
  return annotationsAt(`Fallow: ${kind}`, [kind, ...names].join(": "), found);
};

/** 指摘と別に落とす門（.fallowrc.json の failOnWeakening など）。audit-verdict は、指摘の側に出ている */
const gateAnnotations = (gates: unknown): Annotation[] => {
  const { "audit-verdict": _, ...others } = isRecord(gates) ? gates : {};
  return Object.entries(others)
    .filter(([, gate]) => isRecord(gate) && gate.status === "fail" && gate.enforced === true)
    .map(([name]) => ({ title: `Fallow: ${name}`, message: `${name}（場所はログにあります）` }));
};

/** 足したものと、前からあって悪化したもの（.fallowrc.json の audit.worsened） */
const isCause = (found: Record<string, unknown>): boolean =>
  (found.introduced === true || found.attribution === "worsened") &&
  found.effective_severity !== "warn";

/**
 * `fallow audit --format json` の答えから、落ちた理由だけを出す。
 * 形が変わって読めないときは空（合否は Fallow の終了コードで決める）
 */
export const fallowAnnotations = (json: unknown): Annotation[] => {
  const report = isRecord(json) ? json : {};
  const [deadCode, complexity, duplication] = [
    report.dead_code,
    report.complexity,
    report.duplication,
  ].map((part) => (isRecord(part) ? part : {}));
  return [
    ...Object.entries({ ...deadCode, complexity: complexity.findings }).flatMap(([kind, list]) =>
      recordsIn(list)
        .filter(isCause)
        .flatMap((found) => fallowFinding(kind, found)),
    ),
    ...recordsIn(duplication.clone_groups)
      .filter(isCause)
      .flatMap((found) => fallowFinding("duplication", found)),
    ...gateAnnotations(report.gate_outcomes),
  ];
};

/** `fallow audit --json-file` のファイルから出す。場所を出せないだけで、落ちたことは変わらないので、読めなくても投げない */
export const annotateFallowReport = (file: string): void => {
  try {
    annotate(fallowAnnotations(JSON.parse(readFileSync(file, "utf8"))));
  } catch (error) {
    console.error(`Fallow の結果のファイルを読めない: ${String(error)}`);
  }
};
