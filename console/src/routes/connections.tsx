import { createFileRoute } from "@tanstack/react-router";

import { AccountOnly } from "@/components/account-only";
import { SlackCard } from "@/components/slack-card";

export const Route = createFileRoute("/connections")({
  component: () => <AccountOnly>{(account) => <SlackCard account={account} />}</AccountOnly>,
});
