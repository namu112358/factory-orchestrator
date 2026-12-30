import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";

import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { SettingsCard } from "@/components/settings-card";
import { SlackTarget, SlackTest } from "@/components/slack-target";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { saveSlackUser, slackUsersQuery } from "../lib/connections-api.ts";

const ID_HINT = "U0123ABCD";

export function SlackUsersCard({ account }: Readonly<{ account: string }>) {
  const { data, error } = useQuery(slackUsersQuery(account));
  if (data === undefined) return <QueryErrorNote error={error} />;
  const { login, admin, broken, users, placed } = data;
  const others = [...new Set([...users, ...placed].map((user) => user.login))]
    .filter((name) => name !== login)
    .toSorted((a, b) => a.localeCompare(b));
  const target = (name: string, label: string) => (
    <SlackTarget
      label={label}
      placeholder={ID_HINT}
      value={users.find((user) => user.login === name)?.slack_id ?? null}
      placed={placed.find((user) => user.login === name)?.slack_id}
      save={(id) => saveSlackUser(account, { login: name, slack_id: id })}
      queryKey={slackUsersQuery(account).queryKey}
    />
  );
  return (
    <SettingsCard
      title="Slack の DM の宛先"
      description="GitHub の人と、Slack の人を結びます。メンバー ID は、Slack の自分のプロフィールの「︙」から「メンバー ID をコピー」で写せます。空にして保存すると、登録を消します。"
      error={error}
    >
      <div className="grid gap-6">
        {broken && (
          <p className="text-warning-text">
            配るときに置いた対応（SLACK_USERS）に、形の合わない組があるので、DM
            が止まっています。だれか 1 人をここで登録すると、形の合う組と登録で動きます。
          </p>
        )}
        <div className="grid gap-3">
          {target(login, `自分（${login}）`)}
          <SlackTest account={account} repository={null} label="自分にテスト送信" />
        </div>
        {admin && (
          <div className="grid gap-4 border-t pt-4">
            <h3 className="font-medium">ほかの人</h3>
            {others.map((name) => (
              <div key={name}>{target(name, name)}</div>
            ))}
            <AddUser account={account} />
          </div>
        )}
      </div>
    </SettingsCard>
  );
}

function AddUser({ account }: Readonly<{ account: string }>) {
  const queryClient = useQueryClient();
  const add = useMutation({
    mutationFn: (user: { login: string; slack_id: string }) => saveSlackUser(account, user),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const given = new FormData(form);
    const [login, id] = [given.get("login"), given.get("slack_id")];
    if (typeof login !== "string" || typeof id !== "string") return;
    add.mutate(
      { login: login.trim(), slack_id: id.trim() },
      {
        onSuccess: () => {
          form.reset();
          void queryClient.invalidateQueries({ queryKey: slackUsersQuery(account).queryKey });
        },
      },
    );
  };
  const field = "h-10 text-base sm:h-8 sm:max-w-60 sm:text-sm";
  return (
    <form onSubmit={submit} className="grid gap-2" autoComplete="off">
      <div className="grid gap-2 sm:flex">
        <Input
          name="login"
          aria-label="GitHub のログイン名"
          placeholder="GitHub のログイン名"
          className={field}
          required
        />
        <Input
          name="slack_id"
          aria-label="Slack のメンバー ID"
          placeholder={ID_HINT}
          className={field}
          required
        />
        <Button type="submit" variant="outline" className="h-10 sm:h-8" disabled={add.isPending}>
          足す
        </Button>
      </div>
      <ErrorNote error={add.error} />
    </form>
  );
}
