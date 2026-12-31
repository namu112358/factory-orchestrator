type Props = Readonly<{
  repository: string;
  issue: { issue: number; title?: string | undefined };
}>;

export function IssueLink({ repository, issue: { issue, title } }: Props) {
  return <NumberLink path={`${repository}/issues`} number={issue} title={title} />;
}

type PullProps = Readonly<{ repository: string; pr: number; title: string | undefined }>;

export function PullLink({ repository, pr, title }: PullProps) {
  return <NumberLink path={`${repository}/pull`} number={pr} title={title} />;
}

type NumberProps = Readonly<{ path: string; number: number; title: string | undefined }>;

/** 題が無ければ、番号だけを出す */
function NumberLink({ path, number, title }: NumberProps) {
  return (
    <a
      href={`https://github.com/${path}/${number}`}
      target="_blank"
      rel="noreferrer"
      className="font-medium underline-offset-4 wrap-anywhere hover:underline"
    >
      #{number}
      {title !== undefined && ` ${title}`}
    </a>
  );
}
