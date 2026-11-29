import type { BotMessageActionRef, EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { T, useGT } from "gt-react";
import {
  ExternalLinkIcon,
  HelpCircleIcon,
  LockIcon,
  MailIcon,
  ShieldAlertIcon,
} from "lucide-react";

import { useEnvironmentThread } from "../../state/threads";
import { EmailRequestCard } from "../chat/EmailRequestCard";
import { SecretRequestCard } from "../chat/SecretRequestCard";
import { Button } from "../ui/button";

export function BotBubbledActionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly actionRef: BotMessageActionRef;
}) {
  const { environmentId, actionRef } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const threadState = useEnvironmentThread(environmentId, actionRef.threadId);
  const projection = Option.getOrNull(threadState.data);
  const turnItems = projection?.turnItems ?? [];
  const runtimeRequests = projection?.runtimeRequests ?? [];

  const openThread = () => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: actionRef.threadId },
    });
  };

  if (actionRef.kind === "secret_request") {
    const item =
      (actionRef.itemId
        ? turnItems.find(
            (candidate) => candidate.type === "secret_request" && candidate.id === actionRef.itemId,
          )
        : undefined) ??
      turnItems.find(
        (candidate) => candidate.type === "secret_request" && candidate.secretStatus === "pending",
      );

    if (item && item.type === "secret_request") {
      return (
        <div className="mt-2 rounded-lg border border-border/70 bg-background/80 p-2.5">
          <SecretRequestCard environmentId={environmentId} item={item} visibility="local" />
        </div>
      );
    }

    return (
      <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <LockIcon className="size-3.5" />
          {gt("Secret request on worker thread")}
        </span>
        <Button type="button" size="xs" variant="ghost" onClick={openThread}>
          <T>Open thread</T>
          <ExternalLinkIcon className="ml-1 size-3" />
        </Button>
      </div>
    );
  }

  if (actionRef.kind === "email_request") {
    const item =
      (actionRef.itemId
        ? turnItems.find(
            (candidate) => candidate.type === "email_request" && candidate.id === actionRef.itemId,
          )
        : undefined) ??
      turnItems.find(
        (candidate) => candidate.type === "email_request" && candidate.emailStatus === "pending",
      );

    if (item && item.type === "email_request") {
      return (
        <div className="mt-2 rounded-lg border border-border/70 bg-background/80 p-2.5">
          <EmailRequestCard environmentId={environmentId} item={item} visibility="local" />
        </div>
      );
    }

    return (
      <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <MailIcon className="size-3.5" />
          {gt("Email draft on worker thread")}
        </span>
        <Button type="button" size="xs" variant="ghost" onClick={openThread}>
          <T>Open thread</T>
          <ExternalLinkIcon className="ml-1 size-3" />
        </Button>
      </div>
    );
  }

  const runtimeRequest =
    (actionRef.itemId ? runtimeRequests.find((req) => req.id === actionRef.itemId) : undefined) ??
    runtimeRequests.find((req) => req.status === "pending");
  const isPending = runtimeRequest?.status === "pending";
  const Icon = actionRef.kind === "question" ? HelpCircleIcon : ShieldAlertIcon;

  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs">
      <div className="flex items-center gap-2 text-foreground">
        <Icon className="size-3.5 shrink-0 text-warning" />
        <span>
          {actionRef.kind === "question"
            ? gt("Worker thread has a pending question")
            : gt("Worker thread requires approval")}
        </span>
        {runtimeRequest && !isPending ? (
          <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
            {runtimeRequest.status}
          </span>
        ) : null}
      </div>
      <Button type="button" size="xs" variant="outline" onClick={openThread}>
        <T>Review in thread</T>
        <ExternalLinkIcon className="ml-1 size-3" />
      </Button>
    </div>
  );
}
