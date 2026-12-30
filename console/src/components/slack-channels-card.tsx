import { useQuery } from "@tanstack/react-query";

import { PerRepository } from "@/components/per-repository";
import { SettingsCard } from "@/components/settings-card";
import { SlackTarget, SlackTest } from "@/components/slack-target";

import { saveSlackChannel, slackChannelsQuery } from "../lib/connections-api.ts";

export function SlackChannelsCard({ account }: Readonly<{ account: string }>) {
  const query = useQuery(slackChannelsQuery(account));
  return (
    <SettingsCard
      title="Slack のまとめのチャンネル"
      description="1 時間ごとのまとめを出す先です。配った後に失敗が増えた知らせは、動いているリポジトリのうち、名前の順で最初のチャンネルに 1 通だけ出ます。チャンネル ID は、チャンネルの詳細のいちばん下にあります。先に、チャンネルで /invite @App の名前 を送って、App を招いてください。変えられるのは、GitHub でそのリポジトリの Admin の権限を持つ人です。"
      error={null}
    >
      <PerRepository query={query}>
        {({ repositories }) => (
          <ul>
            {repositories.map(({ repository, admin, channel }) => (
              <li key={repository} className="grid gap-3 border-t py-4">
                {admin ? (
                  <>
                    <SlackTarget
                      label={repository}
                      placeholder="C0123ABCD"
                      value={channel}
                      save={(next) =>
                        saveSlackChannel(account, { repository, channel: next, shown: channel })
                      }
                      queryKey={slackChannelsQuery(account).queryKey}
                    />
                    <SlackTest
                      account={account}
                      repository={repository}
                      label={`${repository} のチャンネルにテスト送信`}
                    />
                  </>
                ) : (
                  <p className="font-medium wrap-anywhere">{repository}</p>
                )}
                <p className="text-xs text-muted-foreground">
                  {channel === null
                    ? "ここでは選んでいません。配るときに置いたチャンネルがあれば、そこに出ます。"
                    : !admin && channel}
                </p>
              </li>
            ))}
          </ul>
        )}
      </PerRepository>
    </SettingsCard>
  );
}
