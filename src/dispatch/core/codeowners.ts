/** CODEOWNERS の書き方のうち、パスの当て方（https://docs.github.com/articles/about-code-owners） */

/** パスの何文字めまで当たったかから、次に進める所を全部返す */
type Step = (path: string, at: number) => number[];

const upTo = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

const segmentEnd = (path: string, at: number): number => {
  const slash = path.indexOf("/", at);
  return slash === -1 ? path.length : slash;
};

const anyDirectories: Step = (path, at) => [
  at,
  ...upTo(at + 1, path.length).filter((next) => path[next - 1] === "/"),
];

const WILD: ReadonlyMap<string, Step> = new Map([
  ["**/", anyDirectories],
  ["**", (path, at) => upTo(at, path.length)],
  ["*", (path, at) => upTo(at, segmentEnd(path, at))],
  ["?", (path, at) => (at < segmentEnd(path, at) ? [at + 1] : [])],
]);

const literal =
  (text: string): Step =>
  (path, at) =>
    path.startsWith(text, at) ? [at + text.length] : [];

/** 正規表現に直すと、`**` を重ねた書き方で時間が爆発しうるので、当たる所の集まりを 1 つずつ進める */
function matcherOf(pattern: string): (path: string) => boolean {
  const steps = pattern
    .replace(/^\//u, "")
    .replace(/\/$/u, "")
    .split(/(\*\*\/|\*\*|\*|\?)/u)
    .map((part) => WILD.get(part) ?? literal(part));
  // 途中か頭に / のある書き方だけが、リポジトリの根から始まる
  if (!pattern.slice(0, -1).includes("/")) steps.unshift(anyDirectories);
  // `docs/*` は直下だけに当たる。ほかは、当たった場所がディレクトリなら、その下にも当たる
  const onlyHere = pattern.endsWith("/*");
  return (path) => {
    let reached = [0];
    for (const step of steps) reached = [...new Set(reached.flatMap((at) => step(path, at)))];
    return reached.some((at) => at === path.length || (!onlyHere && path[at] === "/"));
  };
}

/** 持ち主の付くパスだけを返す。後の行が勝ち、持ち主を書かない行は、その場所を持ち主なしに戻す */
export function ownedPaths(codeowners: string, paths: readonly string[]): string[] {
  const rules = codeowners.split("\n").flatMap((line) => {
    const [pattern, ...owners] = line
      .replace(/(?:^|\s)#.*$/u, "")
      .trim()
      .split(/\s+/u);
    return pattern ? [{ matches: matcherOf(pattern), owned: owners.length > 0 }] : [];
  });
  return paths.filter((path) => rules.findLast(({ matches }) => matches(path))?.owned === true);
}
