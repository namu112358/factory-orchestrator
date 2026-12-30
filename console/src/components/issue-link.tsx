type Props = Readonly<{
  repository: string;
  issue: { issue: number; title?: string };
}>;

/** 題が無ければ、番号だけを出す */
export function IssueLink({ repository, issue: { issue, title } }: Props) {
  return (
    <a
      href={`https://github.com/${repository}/issues/${issue}`}
      target="_blank"
      rel="noreferrer"
      className="font-medium underline-offset-4 wrap-anywhere hover:underline"
    >
      #{issue}
      {title !== undefined && ` ${title}`}
    </a>
  );
}
