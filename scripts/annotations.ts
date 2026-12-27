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
  return `::error ${[...place, `title=${escapeProperty(title)}`].join(",")}::${escapeData(message)}`;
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

const fallowAnnotation = (kind: string, found: Record<string, unknown>): Annotation => {
  const names = [found.export_name, found.member_name, found.name].map(textOf);
  const path = textOf(found.path);
  return {
    title: `Fallow: ${kind}`,
    message: [kind, ...names].filter((text) => text !== "").join(": "),
    ...(path !== "" && { path, line: Number(found.line ?? 1) }),
  };
};

/**
 * `fallow audit --format json` の答えから、変更が足したもの（introduced）で、落とす重さのものだけを出す。ほかは落ちた理由でない。
 * 形が変わって読めないときは空（合否は Fallow の終了コードで決める）
 */
export const fallowAnnotations = (json: unknown): Annotation[] => {
  const report = isRecord(json) ? json : {};
  // 複雑さは種類の名前を持たない（findings の 1 つだけ）
  const complexity = isRecord(report.complexity) ? { complexity: report.complexity.findings } : {};
  return [report.dead_code, complexity, report.duplication]
    .filter(isRecord)
    .flatMap((group) => Object.entries(group))
    .flatMap(([kind, list]) =>
      recordsIn(list)
        .filter((found) => found.introduced === true && found.effective_severity !== "warn")
        .map((found) => fallowAnnotation(kind, found)),
    );
};
