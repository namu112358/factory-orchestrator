/** CODEOWNERS の書き方のうち、パスの当て方（https://docs.github.com/articles/about-code-owners） */

const escaped = (text: string): string => text.replaceAll(/[.+^${}()|[\]\\]/gu, String.raw`\$&`);

const PARTS: Readonly<Record<string, string>> = {
  "**/": "(?:.*/)?",
  "**": ".*",
  "*": "[^/]*",
  "?": "[^/]",
};

function patternOf(pattern: string): RegExp {
  const path = pattern.replace(/^\//u, "").replace(/\/$/u, "");
  const source = path
    .split(/(\*\*\/|\*\*|\*|\?)/u)
    .map((part) => PARTS[part] ?? escaped(part))
    .join("");
  // 途中か頭に / のある書き方だけが、リポジトリの根から始まる
  const head = pattern.slice(0, -1).includes("/") ? "" : "(?:.*/)?";
  // `docs/*` は直下だけに当たる。ほかは、当たった場所がディレクトリなら、その下にも当たる
  const tail = pattern.endsWith("/*") ? "" : "(?:/.*)?";
  return new RegExp(`^${head}${source}${tail}$`, "u");
}

/** 持ち主の付くパスだけを返す。後の行が勝ち、持ち主を書かない行は、その場所を持ち主なしに戻す */
export function ownedPaths(codeowners: string, paths: readonly string[]): string[] {
  const rules = codeowners.split("\n").flatMap((line) => {
    const [pattern, ...owners] = line
      .replace(/(?:^|\s)#.*$/u, "")
      .trim()
      .split(/\s+/u);
    return pattern ? [{ match: patternOf(pattern), owned: owners.length > 0 }] : [];
  });
  return paths.filter((path) => rules.findLast(({ match }) => match.test(path))?.owned === true);
}
