import { useQuery } from "@tanstack/react-query";

import {
  ConnectionCard,
  ConnectionField,
  ConnectionForm,
  Registration,
} from "@/components/connection-parts";
import { QueryErrorNote } from "@/components/error-note";
import { buttonVariants } from "@/components/ui/button";

import { connectSlack, type Slack, slackQuery } from "../lib/connections-api.ts";

export function SlackCard({ account }: Readonly<{ account: string }>) {
  const query = slackQuery(account);
  const { data, error } = useQuery(query);
  if (data === undefined) return <QueryErrorNote error={error} />;
  const shown = data.stored?.shown;
  return (
    <ConnectionCard
      of={{ account, service: "slack", name: "Slack", what: "知らせ", queryKey: query.queryKey }}
      description="人の番になった Issue を担当者に DM で知らせ、1 時間ごとのまとめをチャンネルに出します。"
      connection={data}
      shown={
        <p className="font-medium wrap-anywhere">
          {shown?.team}（{shown?.bot}）
        </p>
      }
    >
      <Connect account={account} slack={data} />
    </ConnectionCard>
  );
}

type Props = Readonly<{ account: string; slack: Slack }>;

function Connect({ account, slack: { create_url: createUrl, stored } }: Props) {
  return (
    <Registration
      connected={stored?.current === true}
      change="トークンを替える"
      steps={
        <>
          <li>
            Slack の App を作り、ワークスペースに入れます。権限とボタンの設定は入れてあります。
            {createUrl === null ? (
              <p className="text-muted-foreground">
                本体の Worker の URL がまだ分からないので、作成の画面を開けません。
              </p>
            ) : (
              <p className="pt-2">
                <a
                  href={createUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonVariants({ variant: "outline", className: "h-10 sm:h-8" })}
                >
                  Slack の App を作る
                </a>
              </p>
            )}
          </li>
          <li>できた App の画面から、次の 2 つを写して登録します。</li>
        </>
      }
    >
      {(close) => (
        <ConnectionForm
          names={["bot_token", "signing_secret"]}
          save={(input) => connectSlack(account, input)}
          queryKey={slackQuery(account).queryKey}
          onSaved={close}
        >
          <ConnectionField
            secret
            name="bot_token"
            label="Bot User OAuth Token"
            hint="「OAuth & Permissions」にある、xoxb- で始まる値です。"
          />
          <ConnectionField
            secret
            name="signing_secret"
            label="Signing Secret"
            hint="「Basic Information」にあります。DM のボタンを押した人を確かめるのに使います。"
          />
        </ConnectionForm>
      )}
    </Registration>
  );
}
