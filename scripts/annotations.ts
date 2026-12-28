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
