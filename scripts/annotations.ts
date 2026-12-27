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

/** 重複は、写しのある場所の全部を持つ。どれが足した側かは分からないので、全部に出す */
const cloneAnnotations = (found: Record<string, unknown>): Annotation[] =>
  recordsIn(found.instances).map((at) =>
    fallowAnnotation("duplication", { path: at.file, line: at.start_line }),
  );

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
        .map((found) => fallowAnnotation(kind, found)),
    ),
    ...recordsIn(duplication.clone_groups).filter(isCause).flatMap(cloneAnnotations),
  ];
};
