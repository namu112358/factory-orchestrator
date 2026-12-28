import { createFileRoute } from "@tanstack/react-router";

import { AccountOnly } from "@/components/account-only";
import { SlackCard } from "@/components/slack-card";
import { SlackChannelsCard } from "@/components/slack-channels-card";
import { SlackUsersCard } from "@/components/slack-users-card";

export const Route = createFileRoute("/connections")({
  component: () => (
    <AccountOnly>
      {(account) => (
        <>
          <SlackCard account={account} />
          <SlackUsersCard account={account} />
          <SlackChannelsCard account={account} />
        </>
      )}
    </AccountOnly>
  ),
});
