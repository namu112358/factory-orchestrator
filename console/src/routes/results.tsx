import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { AccountOnly } from "@/components/account-only";
import { PerRepository } from "@/components/per-repository";
import { ResultsCard } from "@/components/results-card";

import { resultsQuery } from "../lib/api.ts";

export const Route = createFileRoute("/results")({
  component: () => <AccountOnly>{(account) => <Results account={account} />}</AccountOnly>,
});

function Results({ account }: Readonly<{ account: string }>) {
  return (
    <PerRepository query={useQuery(resultsQuery(account))}>
      {({ days, repositories }) => (
        <>
          <p className="text-muted-foreground">
            この {days} 日にマージした PR が、いくらかかり、マージの後どうなったかを並べます。
          </p>
          {repositories.map((results) => (
            <ResultsCard key={results.repository} results={results} />
          ))}
          <ul className="grid list-disc gap-1 pl-4 text-xs text-muted-foreground">
            <li>費用は Claude Code の見積もりです。請求の額とは限りません。</li>
            <li>
              「戻された」「直しを生んだ」は、マージから 14 日の内に、ほかの PR や Issue
              の本文が名指ししたものだけです。書き漏れや、記録を始める前の分は入りません。
            </li>
          </ul>
        </>
      )}
    </PerRepository>
  );
}
