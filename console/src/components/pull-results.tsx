import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { PerRepository } from "@/components/per-repository";
import { ResultsCard } from "@/components/results-card";

import { resultsQuery } from "../lib/api.ts";

/** 費用の記録を全部読むので、開くまで聞かない */
export function PullResults({ account }: Readonly<{ account: string }>) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium">PR ごとの費用と結果</summary>
      {open && (
        <div className="grid gap-4 pt-4">
          <Results account={account} />
        </div>
      )}
    </details>
  );
}

function Results({ account }: Readonly<{ account: string }>) {
  return (
    <PerRepository query={useQuery(resultsQuery(account))}>
      {({ days, repositories }) => (
        <>
          {repositories.map((results) => (
            <ResultsCard key={results.repository} results={results} />
          ))}
          <ul className="grid list-disc gap-1 pl-4 text-xs text-muted-foreground">
            <li>この {days} 日にマージした PR です。「自動」は、AI の回が作った PR です。</li>
            <li>費用は Claude Code の見積もりです。請求の額とは限りません。</li>
            <li>
              トークンは、キャッシュの読み書きも含みます。「うちキャッシュ」は、そのうち単価の安い、キャッシュの読み取りです。
            </li>
            <li>
              人と進めたセッションの分は、PR を作った時刻と、作業が替わった時刻で分けています。
            </li>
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
