import {
  emailDraftController,
  flushPendingEmailDraftEdits,
  type EmailRequestItem,
} from "@t3tools/client-runtime/email-request";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, MailIcon } from "lucide-react";
import { memo, useEffect, useState, useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ComposerBanner } from "./ComposerBanner";
import { EmailDraftComposer, useRegisterWebEmailDraftTransport } from "./EmailRequestCard";

const NOOP_SUBSCRIBE = () => () => {};

export const ComposerEmailDraftPanel = memo(function ComposerEmailDraftPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly pendingEmailRequests: ReadonlyArray<EmailRequestItem>;
}) {
  const gt = useGT();
  const { pendingEmailRequests } = props;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const panelThreadId = pendingEmailRequests[0]?.threadId;

  useRegisterWebEmailDraftTransport(props.environmentId, panelThreadId);

  // Reconcile every pending draft in this thread (including collapsed or off-page drafts)
  // and prune sessions for drafts that were answered or cancelled elsewhere.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles external server revisions into the module-level headless draft controller
  useEffect(() => {
    if (panelThreadId === undefined) return;
    const activeIds = new Set<string>();
    for (const item of pendingEmailRequests) {
      activeIds.add(item.id);
      emailDraftController.reconcile(props.environmentId, item);
    }
    emailDraftController.pruneThread(props.environmentId, panelThreadId, activeIds);
  }, [props.environmentId, panelThreadId, pendingEmailRequests]);

  const matchedIndex =
    selectedId === null
      ? -1
      : pendingEmailRequests.findIndex((candidate) => candidate.id === selectedId);
  const activeIndex = matchedIndex >= 0 ? matchedIndex : 0;
  const activeItem = pendingEmailRequests[activeIndex];
  const activeSubscribe =
    activeItem !== undefined
      ? emailDraftController.getSubscriber(props.environmentId, activeItem.threadId, activeItem.id)
      : NOOP_SUBSCRIBE;
  const activeSnapshot = useSyncExternalStore(activeSubscribe, () =>
    activeItem !== undefined
      ? emailDraftController.getSnapshot(props.environmentId, activeItem)
      : null,
  );

  if (activeItem === undefined) return null;

  const total = pendingEmailRequests.length;
  const subjectPreview =
    (activeSnapshot?.fields.subject ?? activeItem.draft.subject).trim() || gt("(no subject)");

  const goToIndex = (nextIndex: number) => {
    const wrapped = (nextIndex + total) % total;
    const nextItem = pendingEmailRequests[wrapped];
    if (!nextItem || nextItem.id === activeItem.id) return;
    void emailDraftController.flushDraft(props.environmentId, activeItem.threadId, activeItem.id);
    setSelectedId(nextItem.id);
  };

  return (
    <div data-email-draft-panel="true">
      <Collapsible
        open={!collapsed}
        onOpenChange={(open) => {
          if (!open) {
            void flushPendingEmailDraftEdits(props.environmentId, activeItem.threadId);
          }
          setCollapsed(!open);
        }}
      >
        <ComposerBanner.Row className="px-2 py-1">
          <ComposerBanner.Icon>
            <MailIcon className="size-3.5" aria-hidden />
          </ComposerBanner.Icon>
          <CollapsibleTrigger
            render={<button type="button" />}
            aria-label={collapsed ? gt("Show email draft") : gt("Hide email draft")}
            data-email-draft-toggle={collapsed ? "collapsed" : "expanded"}
            className="col-start-2 row-start-1 flex min-w-0 cursor-pointer items-center gap-1 rounded-(--composer-banner-inner-radius) px-1 py-0.5 text-start hover:bg-foreground/5 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <span className="shrink-0 font-medium text-foreground">
              <T>Email draft</T>
            </span>
            <ComposerBanner.Separator />
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{subjectPreview}</span>
          </CollapsibleTrigger>
          <ComposerBanner.Actions className="gap-0.5">
            {total > 1 ? (
              <span className="inline-flex items-center gap-0.5">
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Previous email draft")}
                  onClick={() => goToIndex(activeIndex - 1)}
                >
                  <ChevronLeftIcon className="size-3.5" />
                </Button>
                <ComposerBanner.Count data-testid="email-draft-pagination-count">
                  {activeIndex + 1}/{total}
                </ComposerBanner.Count>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Next email draft")}
                  onClick={() => goToIndex(activeIndex + 1)}
                >
                  <ChevronRightIcon className="size-3.5" />
                </Button>
              </span>
            ) : null}
            <CollapsibleTrigger
              render={<Button type="button" size="icon-xs" variant="ghost" />}
              aria-label={collapsed ? gt("Show email draft") : gt("Hide email draft")}
            >
              <ChevronDownIcon className={cn("size-3.5", collapsed && "rotate-180")} />
            </CollapsibleTrigger>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        <CollapsiblePanel>
          <EmailDraftComposer
            key={activeItem.id}
            environmentId={props.environmentId}
            item={activeItem}
          />
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
});
