import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EmailRequestError,
  ServerSettingsError,
  type OrchestrationV2EmailAttachment,
  type OrchestrationV2EmailDraft,
  type OrchestrationV2EmailEditedField,
  type OrchestrationV2EmailRequestStatus,
  ProjectId,
  ProviderInstanceId,
  type OrchestrationV2ServerCommand,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { MaxOpsBeforeYield } from "effect/Scheduler";
import * as TestClock from "effect/testing/TestClock";

import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { emailRecordReplaces } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { validateAttachmentTotals } from "./emailAttachments.ts";
import * as EmailRequests from "./EmailRequests.ts";
import * as Mailer from "./Mailer.ts";
import * as MailInbox from "./MailInbox.ts";

const threadId = ThreadId.make("thread-email");
const turnItemId = TurnItemId.make("turn-item:email-request:1");
const accounts = [
  { name: "school", from: "Ada <ada@school.edu>" },
  { name: "gmail", from: "Ada <ada@gmail.com>" },
];
const drafted: OrchestrationV2EmailDraft = {
  account: "school",
  to: ["prof@school.edu"],
  cc: [],
  bcc: [],
  subject: "Office hours",
  body: "Can we meet Tuesday?",
};

const withService = <A, E>(
  body: (input: {
    readonly service: EmailRequests.EmailRequests["Service"];
    readonly sent: Array<OrchestrationV2EmailDraft>;
    readonly sentAttachments: Array<ReadonlyArray<Mailer.ResolvedEmailAttachment>>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
    readonly withRestartedService: <B, E2>(
      fn: (restarted: EmailRequests.EmailRequests["Service"]) => Effect.Effect<B, E2>,
    ) => Effect.Effect<B, E2>;
  }) => Effect.Effect<A, E>,
  options: {
    readonly runStatus?: string;
    readonly sendFails?: boolean;
    readonly startFailure?: "before" | "after";
    readonly settingsUnavailable?: boolean;
    readonly rejectedRecipients?: readonly string[];
    /** Holds a send until it opens, and signals once a send is waiting on it. */
    readonly sendGate?: {
      readonly started: Deferred.Deferred<void>;
      readonly open: Deferred.Deferred<void>;
    };
    readonly workspaceRoot?: string;
    readonly baseDir?: string;
    readonly attachmentsDir?: string;
    readonly replyHeaders?: Readonly<Record<string, string>>;
    readonly inboxAttachmentBytes?: () => Effect.Effect<{
      readonly contentType: string;
      readonly filename?: string;
      readonly bytes: Uint8Array;
    }>;
  } = {},
) =>
  Effect.gen(function* () {
    const sent: Array<OrchestrationV2EmailDraft> = [];
    const sentAttachments: Array<ReadonlyArray<Mailer.ResolvedEmailAttachment>> = [];
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let emailStatus: OrchestrationV2EmailRequestStatus = "pending";
    let deliveryAttemptId: string | undefined;
    let cardId: string = turnItemId;
    let cardDraft = drafted;
    let cardInitialDraft: OrchestrationV2EmailDraft | undefined = drafted;
    let cardLastAgentDraft: OrchestrationV2EmailDraft | undefined = drafted;
    let cardRetainedAttachments: ReadonlyArray<OrchestrationV2EmailAttachment> = [];
    let cardRevision = 1;
    let cardSeenRevision = 1;
    let cardLastEditedBy: "agent" | "user" = "agent";
    let cardEdited: ReadonlyArray<OrchestrationV2EmailEditedField> | undefined = undefined;
    let rejectedRecipients: readonly string[] | undefined;
    let recorded = false;
    const extraLayers = [
      ...(options.settingsUnavailable
        ? [
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.fail(
                new ServerSettingsError({
                  settingsPath: "settings.json",
                  operation: "read-file",
                  cause: new Error("unavailable"),
                }),
              ),
            }),
          ]
        : []),
      ...(options.workspaceRoot !== undefined
        ? [
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () =>
                Effect.succeedSome({
                  id: ProjectId.make("project-1"),
                  workspaceRoot: options.workspaceRoot!,
                } as never),
            }),
          ]
        : []),
      ...(options.attachmentsDir !== undefined && options.baseDir !== undefined
        ? [
            NodeServices.layer,
            Layer.succeed(ServerConfig.ServerConfig, {
              baseDir: options.baseDir,
              attachmentsDir: options.attachmentsDir,
            } as never),
          ]
        : []),
    ];
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      ...extraLayers,
      Layer.mock(MailInbox.MailInbox)({
        accounts: Effect.succeed({
          accounts: [{ name: "gmail" }],
          taggingEnabled: false,
          refreshAvailable: false,
        }),
        search: () =>
          Effect.succeed({
            messages: [
              {
                account: "gmail",
                messageId: "original@example.invalid",
                timestamp: 1,
                tags: ["inbox"],
                headersTruncated: false,
                headers: {
                  From: "Ada <ada@example.invalid>",
                  Subject: "Tuesday meeting",
                },
              },
            ],
            total: 1,
            nextOffset: null,
            freshness: "existing_index_remote_unverified" as const,
          }),
        attachmentBytes:
          options.inboxAttachmentBytes ??
          (() =>
            Effect.succeed({
              contentType: "application/pdf",
              filename: "agenda.pdf",
              bytes: new Uint8Array([1, 2, 3, 4]),
            })),
        replyContext: () =>
          Effect.succeed({
            account: "gmail",
            messageId: "original@example.invalid",
            timestamp: 1,
            tags: ["unread"],
            headersTruncated: false,
            headers: options.replyHeaders ?? {
              From: "Ada <ada@example.invalid>",
              To: "Ada <ada@gmail.com>, Bob <bob@example.invalid>",
              Cc: "Carol <carol@example.invalid>",
              Subject: "Tuesday meeting",
              "reply-to": "reply@example.invalid",
              references: "<earlier@example.invalid>",
              "message-id": "<original@example.invalid>",
            },
          }),
      }),
      Layer.succeed(
        Mailer.Mailer,
        Mailer.Mailer.of({
          accounts: Effect.succeed(accounts),
          report: Effect.succeed({ file: "accounts.conf", accounts: [] }),
          send: (_sender, draft, attachments) =>
            Effect.gen(function* () {
              if (options.sendGate !== undefined) {
                yield* Deferred.succeed(options.sendGate.started, undefined);
                yield* Deferred.await(options.sendGate.open);
              }
              if (options.sendFails) {
                return yield* new EmailRequestError({
                  reason: "send_failed",
                  detail: "535 Authentication failed",
                });
              }
              sent.push(draft);
              sentAttachments.push(attachments ?? []);
              return { rejectedRecipients: options.rejectedRecipients ?? [] };
            }),
        }),
      ),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        // Reads, then yields, so concurrent answers can both see the card pending.
        getThreadRecords: () =>
          Effect.sync(
            () =>
              ({
                thread: { id: threadId, deletedAt: null, worktreePath: null },
                runs: [
                  {
                    id: "run-1",
                    status: options.runStatus ?? "running",
                    ordinal: 1,
                    rootNodeId: "node-root",
                    providerInstanceId: "claudeAgent",
                  },
                ],
                turnItems: [
                  {
                    id: cardId,
                    threadId,
                    runId: "run-1",
                    nodeId: "node-root",
                    ordinal: 1,
                    type: "email_request",
                    accounts,
                    draft: cardDraft,
                    deliveryAttemptId,
                    ...(cardInitialDraft === undefined ? {} : { initialDraft: cardInitialDraft }),
                    ...(cardLastAgentDraft === undefined
                      ? {}
                      : { lastAgentDraft: cardLastAgentDraft }),
                    ...(cardRetainedAttachments.length > 0
                      ? { retainedAttachments: cardRetainedAttachments }
                      : {}),
                    draftRevision: cardRevision,
                    agentSeenRevision: cardSeenRevision,
                    lastEditedBy: cardLastEditedBy,
                    emailStatus,
                    ...(cardEdited === undefined ? {} : { edited: cardEdited }),
                    rejectedRecipients,
                  },
                ],
              }) as never,
          ).pipe(Effect.tap(() => Effect.yieldNow)),
        dispatch: (command) =>
          Effect.suspend(() => {
            dispatched.push(command);
            if (command.type !== "email_request.record") return Effect.succeed({} as never);
            if (
              command.expectedEmailStatus !== undefined &&
              emailStatus !== command.expectedEmailStatus
            ) {
              return Effect.fail({
                _tag: "OrchestratorDispatchError",
                cause: `email_request_status_mismatch:${emailStatus}`,
                message: `email_request_status_mismatch:${emailStatus}`,
              } as never);
            }
            if (
              command.expectedDraftRevision !== undefined &&
              cardRevision !== command.expectedDraftRevision
            ) {
              return Effect.fail({
                _tag: "OrchestratorDispatchError",
                cause: `email_request_revision_mismatch:${cardRevision}`,
                message: `email_request_revision_mismatch:${cardRevision}`,
              } as never);
            }
            const start = command.deliveryAttemptId && !command.expectedDeliveryAttemptId;
            const failedStart = () =>
              Effect.fail({
                _tag: "OrchestratorDispatchError",
                message: "storage failure",
              } as never);
            if (start && options.startFailure === "before") return failedStart();
            const pendingRevisionAdvances =
              emailStatus === "pending" &&
              command.emailStatus === "pending" &&
              ((command.draftRevision !== undefined && command.draftRevision > cardRevision) ||
                (command.agentSeenRevision !== undefined &&
                  command.agentSeenRevision > cardSeenRevision));
            cardId = command.turnItemId;
            if (
              !recorded ||
              pendingRevisionAdvances ||
              deliveryAttemptId !== command.deliveryAttemptId ||
              emailRecordReplaces(emailStatus, command.emailStatus)
            ) {
              if (!recorded) {
                cardInitialDraft = command.initialDraft ?? command.draft;
                cardLastAgentDraft = command.lastAgentDraft ?? cardInitialDraft;
              } else if (command.lastAgentDraft !== undefined) {
                cardLastAgentDraft = command.lastAgentDraft;
              }
              recorded = true;
              emailStatus = command.emailStatus;
              deliveryAttemptId = command.deliveryAttemptId;
              if (command.emailStatus === "pending") {
                const byStorage = new Map<string, OrchestrationV2EmailAttachment>();
                for (const list of [
                  cardRetainedAttachments,
                  cardDraft.attachments,
                  command.draft.attachments,
                ]) {
                  if (!list) continue;
                  for (const att of list) {
                    const storageId =
                      att.source.kind === "uploaded"
                        ? att.source.attachmentId
                        : att.source.stagedAttachmentId;
                    if (storageId === undefined || storageId.startsWith("pending-")) continue;
                    byStorage.set(storageId, att);
                  }
                }
                cardRetainedAttachments = Array.from(byStorage.values());
              } else if (command.emailStatus !== "cancelled") {
                cardRetainedAttachments = [];
              }
              cardDraft = command.draft;
              cardRevision = command.draftRevision ?? cardRevision;
              cardSeenRevision = command.agentSeenRevision ?? cardSeenRevision;
              cardLastEditedBy = command.lastEditedBy ?? cardLastEditedBy;
              cardEdited = command.edited;
              rejectedRecipients = command.rejectedRecipients;
            }
            if (start && options.startFailure === "after") return failedStart();
            return Effect.succeed({} as never);
          }),
      }),
    );
    return yield* Effect.gen(function* () {
      const service = yield* EmailRequests.EmailRequests;
      const withRestartedService = <B, E2>(
        fn: (restarted: EmailRequests.EmailRequests["Service"]) => Effect.Effect<B, E2>,
      ) =>
        Effect.gen(function* () {
          const restarted = yield* EmailRequests.EmailRequests;
          return yield* fn(restarted);
        }).pipe(Effect.provide(EmailRequests.layer.pipe(Layer.provide(layerDependencies))));
      return yield* body({ service, sent, sentAttachments, dispatched, withRestartedService });
    }).pipe(Effect.provide(EmailRequests.layer.pipe(Layer.provide(layerDependencies))));
  });

it.effect("sends the user's edited email, records edits, and wakes the agent", () =>
  withService(({ service, sent, dispatched }) =>
    Effect.gen(function* () {
      const edited = {
        ...drafted,
        account: "gmail",
        subject: "Office hours (Tue)",
      };
      yield* service.answer({
        threadId,
        turnItemId,
        baseRevision: 1,
        answer: { type: "send", draft: edited },
      });
      assert.deepEqual(sent, [edited]);
      assert.equal(dispatched.length, 2);
      assert.deepInclude(dispatched[0], { emailStatus: "pending", draft: edited });
      const record = dispatched[1] as Extract<
        OrchestrationV2ServerCommand,
        { type: "email_request.record" }
      >;
      assert.equal(record.type, "email_request.record");
      assert.equal(record.emailStatus, "sent");
      assert.deepEqual(record.draft, edited);
      assert.deepEqual(record.edited, ["from", "subject"]);
      assert.include(record.wake?.text ?? "", "Ada <ada@gmail.com>");
      assert.include(record.wake?.text ?? "", "Edited fields before sending: from, subject.");
      assert.equal(record.wake?.notification.outcome, "completed");
    }),
  ),
);

it.effect("records partial SMTP acceptance without retrying accepted recipients", () =>
  withService(
    ({ service, dispatched, sent }) =>
      Effect.gen(function* () {
        const compose = {
          ...draftInput,
          request: { ...draftInput.request, clientRequestId: "partial" },
        };
        const created = yield* service.draft(compose);
        if (created.status !== "pending") assert.fail("missing draft");
        const turnItemId = created.turnItemId;
        const input = {
          threadId,
          turnItemId,
          baseRevision: 1,
          answer: { type: "send", draft: { ...drafted, cc: ["rejected@example.org"] } },
        } as const;
        yield* service.answer(input);
        const record = dispatched.at(-1);
        if (record?.type !== "email_request.record") assert.fail("missing sent record");
        assert.equal(record.emailStatus, "sent");
        assert.deepEqual(record.rejectedRecipients, ["rejected@example.org"]);
        assert.include(record.wake?.text ?? "", "Rejected: rejected@example.org");
        const read = yield* service.readDraft({
          threadId,
          requestNamespace: "test",
          request: { turnItemId },
        });
        assert.deepEqual(read.rejectedRecipients, ["rejected@example.org"]);
        const retry = yield* service.draft(compose);
        if (retry.status !== "sent") assert.fail("expected sent");
        assert.deepEqual(retry.rejectedRecipients, read.rejectedRecipients);
        assert.include(retry.message, "rejected@example.org");
        yield* service.answer(input).pipe(Effect.flip);
        assert.equal(sent.length, 1);
      }),
    { rejectedRecipients: ["rejected@example.org"] },
  ),
);

it.effect("a double click sends once", () =>
  withService(({ service, sent }) =>
    Effect.gen(function* () {
      const answer = service.answer({
        threadId,
        turnItemId,
        baseRevision: 1,
        answer: { type: "send", draft: drafted },
      });
      const results = yield* Effect.all([Effect.result(answer), Effect.result(answer)], {
        concurrency: "unbounded",
      });
      assert.deepEqual(results.map((result) => result._tag).toSorted(), ["Failure", "Success"]);
      assert.equal(sent.length, 1);
    }),
  ),
);

it.effect("discarding sends nothing, wakes the agent, and answers the card once", () =>
  withService(({ service, sent, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        baseRevision: 1,
        answer: { type: "discard" },
      });
      const record = dispatched[0] as Extract<
        OrchestrationV2ServerCommand,
        { type: "email_request.record" }
      >;
      assert.equal(record.emailStatus, "discarded");
      assert.equal(record.wake?.notification.outcome, "cancelled");
      assert.include(record.wake?.text ?? "", "discarded");
      const again = yield* service
        .answer({
          threadId,
          turnItemId,
          baseRevision: 1,
          answer: { type: "send", draft: drafted },
        })
        .pipe(Effect.flip);
      assert.equal(again.reason, "already_answered");
      assert.deepEqual(sent, []);
    }),
  ),
);

it.effect("sends even after the drafting run has completed, and still rejects invalid drafts", () =>
  Effect.gen(function* () {
    yield* withService(
      ({ service, sent }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            baseRevision: 1,
            answer: { type: "send", draft: drafted },
          });
          assert.deepEqual(sent, [drafted]);
        }),
      { runStatus: "completed" },
    );
    yield* withService(({ service, sent }) =>
      Effect.gen(function* () {
        const noRecipients = yield* service
          .answer({
            threadId,
            turnItemId,
            baseRevision: 1,
            answer: { type: "send", draft: { ...drafted, to: [] } },
          })
          .pipe(Effect.flip);
        assert.equal(noRecipients.reason, "no_recipients");
        for (const invalid of ["foo", "<>", "(foo)", "bob@example.com, foo"]) {
          const failure = yield* service
            .answer({
              threadId,
              turnItemId,
              baseRevision: 1,
              answer: { type: "send", draft: { ...drafted, cc: [invalid] } },
            })
            .pipe(Effect.flip);
          assert.equal(failure.reason, "invalid_recipient");
        }
        const unknown = yield* service
          .answer({
            threadId,
            turnItemId,
            baseRevision: 1,
            answer: { type: "send", draft: { ...drafted, account: "work" } },
          })
          .pipe(Effect.flip);
        assert.equal(unknown.reason, "unknown_account");
        assert.deepEqual(sent, []);
      }),
    );
  }),
);

it.effect("a restarted service cannot resend or edit a draft with an unresolved delivery", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const open = yield* Deferred.make<void>();
    yield* withService(
      ({ service, withRestartedService, sent, dispatched }) =>
        Effect.gen(function* () {
          const compose = {
            ...draftInput,
            request: { ...draftInput.request, clientRequestId: "unknown" },
          };
          const created = yield* service.draft(compose);
          if (created.status !== "pending") assert.fail("missing draft");
          const turnItemId = created.turnItemId;
          const input = {
            threadId,
            turnItemId,
            baseRevision: 1,
            answer: { type: "send", draft: { ...drafted, body: "Hi" } },
          } as const;
          const first = yield* service.answer(input).pipe(Effect.forkChild);
          yield* Deferred.await(started);
          yield* Fiber.interrupt(first);
          yield* Deferred.succeed(open, undefined);
          yield* withRestartedService((restarted) =>
            Effect.gen(function* () {
              const read = yield* restarted.readDraft({
                threadId,
                requestNamespace: "test",
                request: { turnItemId },
              });
              assert.isTrue(read.deliveryUnconfirmed);
              const attempt = dispatched.at(-1);
              if (attempt?.type !== "email_request.record" || !attempt.deliveryAttemptId)
                assert.fail("missing attempt");
              assert.include(yield* restarted.draft(compose), {
                status: "pending",
                deliveryUnconfirmed: true,
              });
              assert.equal(
                (yield* restarted.answer(input).pipe(Effect.flip)).reason,
                "delivery_unknown",
              );
              assert.equal(
                (yield* restarted.updateDraft({ ...input, draft: drafted }).pipe(Effect.flip))
                  .reason,
                "delivery_unknown",
              );
              assert.equal(
                (yield* restarted
                  .answer({ ...input, answer: { type: "discard" } })
                  .pipe(Effect.flip)).reason,
                "delivery_unknown",
              );
              yield* restarted.answer({
                ...input,
                baseRevision: read.revision,
                answer: { type: "close_unconfirmed", deliveryAttemptId: attempt.deliveryAttemptId },
              });
              assert.include(yield* restarted.draft(compose), {
                status: "cancelled",
                deliveryUnconfirmed: true,
              });
              assert.isEmpty(sent);
            }),
          );
        }),
      { sendGate: { started, open } },
    );
  }),
);

it.effect("a failed send leaves the card pending and says why", () =>
  withService(
    ({ service, dispatched }) =>
      Effect.gen(function* () {
        const error = yield* service
          .answer({
            threadId,
            turnItemId,
            baseRevision: 1,
            answer: { type: "send", draft: drafted },
          })
          .pipe(Effect.flip);
        assert.equal(error.message, "Could not send the email. 535 Authentication failed");
        assert.lengthOf(dispatched, 2);
        assert.notProperty(dispatched[1], "deliveryAttemptId");
      }),
    { sendFails: true },
  ),
);

const draftInput = {
  threadId,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  requestNamespace: "test",
  request: { to: ["prof@school.edu"], subject: "Office hours", body: "Hi" },
};

it.effect(
  "a native inbox reply returns pending immediately and preserves server-derived threading after user edits",
  () =>
    withService(({ service, sent, dispatched }) =>
      Effect.gen(function* () {
        const result = yield* service.draft({
          ...draftInput,
          request: {
            ...draftInput.request,
            to: [],
            replyTo: { account: "gmail", messageId: "original@example.invalid" },
          },
        });
        assert.equal(result.status, "pending");
        const pending = dispatched[0] as Extract<
          OrchestrationV2ServerCommand,
          { type: "email_request.record" }
        >;
        assert.equal(pending.draft.account, "gmail");
        assert.deepEqual(pending.draft.to, ["reply@example.invalid"]);
        assert.equal(pending.draft.inReplyTo, "<original@example.invalid>");
        assert.deepEqual(sent, []);
        yield* service.answer({
          threadId,
          turnItemId: pending.turnItemId,
          baseRevision: 1,
          answer: {
            type: "send",
            draft: {
              ...pending.draft,
              subject: "User edited subject",
            },
          },
        });
        assert.equal(sent[0]?.inReplyTo, "<original@example.invalid>");
        assert.deepEqual(sent[0]?.references, [
          "<earlier@example.invalid>",
          "<original@example.invalid>",
        ]);
      }),
    ),
);

it.effect("retrying with the same clientRequestId returns the card's current outcome", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      const request = { ...draftInput.request, clientRequestId: "draft-1" };
      const first = yield* service.draft({ ...draftInput, request });
      if (first.status !== "pending") {
        assert.fail(`Expected pending draft, got ${first.status}`);
      }
      const second = yield* service.draft({ ...draftInput, request });
      assert.deepEqual(second, first);
      assert.equal(dispatched.length, 1);

      const edited = {
        ...drafted,
        account: "gmail",
        to: ["prof@school.edu", "ta@school.edu"],
        cc: ["advisor@school.edu"],
        bcc: ["ada@gmail.com"],
      };
      yield* service.answer({
        threadId,
        turnItemId: first.turnItemId,
        baseRevision: 1,
        answer: { type: "send", draft: edited },
      });
      const afterSend = yield* service.draft({ ...draftInput, request });
      assert.deepEqual(afterSend, {
        status: "sent",
        turnItemId: first.turnItemId,
        message: "Email sent.",
        from: "Ada <ada@gmail.com>",
        to: edited.to,
        cc: edited.cc,
        bcc: edited.bcc,
        subject: "Office hours",
        edited: ["from", "to", "cc", "bcc", "body"],
      });
    }),
  ),
);

it.effect(
  "blocks edit_email_draft when the user edited the draft until read_email_draft is called, then allows edits",
  () =>
    withService(({ service }) =>
      Effect.gen(function* () {
        const created = yield* service.draft(draftInput);
        if (created.status !== "pending") assert.fail("expected pending");

        const userUpdate = yield* service.updateDraft({
          threadId,
          turnItemId: created.turnItemId,
          baseRevision: 1,
          draft: { ...drafted, body: "User rewrote the intro.\n\nOriginal closing." },
        });
        assert.equal(userUpdate.revision, 2);
        assert.equal(userUpdate.lastEditedBy, "user");

        // Attempting to edit before reading must fail with conflict.
        const conflict = yield* service
          .editDraft({
            threadId,
            requestNamespace: "test",
            request: {
              turnItemId: created.turnItemId,
              expectedRevision: 1,
              body: "Stale agent overwrite",
            },
          })
          .pipe(Effect.flip);
        assert.equal(conflict.code, "conflict");
        assert.include(conflict.message, "read_email_draft");

        // Reading returns the user's changes and advances agentSeenRevision.
        const read = yield* service.readDraft({
          threadId,
          requestNamespace: "test",
          request: { turnItemId: created.turnItemId },
        });
        assert.equal(read.revision, 2);
        assert.equal(read.lastEditedBy, "user");
        assert.equal(read.draft.body, "User rewrote the intro.\n\nOriginal closing.");
        assert.include(read.editedFields, "body");
        assert.equal(read.initialDraft?.body, "Hi");

        // Even after readDraft ran (e.g. an interrupted read), a stale expectedRevision still fails.
        const staleExpected = yield* service
          .editDraft({
            threadId,
            requestNamespace: "test",
            request: {
              turnItemId: created.turnItemId,
              expectedRevision: 1,
              body: "Interrupted read overwrite",
            },
          })
          .pipe(Effect.flip);
        assert.equal(staleExpected.code, "conflict");

        // Targeted edit with matching expectedRevision now succeeds.
        const edited = yield* service.editDraft({
          threadId,
          requestNamespace: "test",
          request: {
            turnItemId: created.turnItemId,
            expectedRevision: 2,
            edits: [{ oldText: "Original closing.", newText: "Thanks,\nAda" }],
          },
        });
        assert.equal(edited.revision, 3);
        assert.equal(edited.draft.body, "User rewrote the intro.\n\nThanks,\nAda");

        // Stale send and stale discard with outdated baseRevision both fail with draft_conflict.
        const staleSend = yield* service
          .answer({
            threadId,
            turnItemId: created.turnItemId,
            baseRevision: 2,
            answer: { type: "send", draft: drafted },
          })
          .pipe(Effect.flip);
        assert.equal(staleSend.reason, "draft_conflict");
        const staleDiscard = yield* service
          .answer({
            threadId,
            turnItemId: created.turnItemId,
            baseRevision: 2,
            answer: { type: "discard", draft: drafted },
          })
          .pipe(Effect.flip);
        assert.equal(staleDiscard.reason, "draft_conflict");
      }),
    ),
);

it.effect("preserves user edits on discard so read_email_draft can inspect what changed", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      const created = yield* service.draft(draftInput);
      if (created.status !== "pending") assert.fail("expected pending");

      yield* service.answer({
        threadId,
        turnItemId: created.turnItemId,
        baseRevision: 1,
        answer: {
          type: "discard",
          draft: { ...drafted, subject: "Changed before discard", body: "Unsent edits" },
        },
      });
      const record = dispatched.at(-1) as Extract<
        OrchestrationV2ServerCommand,
        { type: "email_request.record" }
      >;
      assert.equal(record.emailStatus, "discarded");
      assert.include(record.wake?.text ?? "", "Edited fields before discarding");

      const read = yield* service.readDraft({
        threadId,
        requestNamespace: "test",
        request: { turnItemId: created.turnItemId },
      });
      assert.equal(read.status, "discarded");
      assert.equal(read.draft.subject, "Changed before discard");
      assert.equal(read.draft.body, "Unsent edits");
      assert.include(read.editedFields, "subject");
      assert.include(read.editedFields, "body");
    }),
  ),
);

it.effect("supports replyAll, inbox search, resolveReply, and inbox MIME part attachments", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const attachmentsDir = (yield* Path.Path).join(baseDir, "attachments");
      yield* withService(
        ({ service, sentAttachments }) =>
          Effect.gen(function* () {
            const searched = yield* service.searchInbox({ query: "Tuesday" });
            assert.isTrue(searched.available);
            assert.equal(searched.messages.length, 1);

            const resolved = yield* service.resolveReply({
              ref: { account: "gmail", messageId: "original@example.invalid" },
              replyAll: true,
            });
            assert.deepEqual(resolved.suggestedTo, ["reply@example.invalid"]);
            assert.deepEqual(resolved.suggestedCc, [
              "Bob <bob@example.invalid>",
              "Carol <carol@example.invalid>",
            ]);
            assert.equal(resolved.suggestedSubject, "Re: Tuesday meeting");

            const created = yield* service.draft({
              ...draftInput,
              request: {
                to: [],
                subject: "",
                body: "See **attached** agenda.",
                replyTo: { account: "gmail", messageId: "original@example.invalid" },
                replyAll: true,
                attachments: [
                  {
                    inboxMessage: { account: "gmail", messageId: "original@example.invalid" },
                    part: 2,
                  },
                ],
              },
            });
            if (created.status !== "pending") assert.fail("expected pending");

            const read = yield* service.readDraft({
              threadId,
              requestNamespace: "test",
              request: { turnItemId: created.turnItemId },
            });
            assert.equal(read.draft.attachments.length, 1);
            assert.equal(read.draft.attachments[0]?.filename, "agenda.pdf");
            assert.deepEqual(read.draft.cc, [
              "Bob <bob@example.invalid>",
              "Carol <carol@example.invalid>",
            ]);

            yield* service.answer({
              threadId,
              turnItemId: created.turnItemId,
              baseRevision: 1,
              answer: {
                type: "send",
                draft: {
                  account: "gmail",
                  to: ["reply@example.invalid"],
                  cc: read.draft.cc,
                  bcc: [],
                  subject: read.draft.subject,
                  body: read.draft.body,
                  attachments: [
                    {
                      id: read.draft.attachments[0]!.id,
                      filename: "agenda.pdf",
                      mimeType: "application/pdf",
                      sizeBytes: 4,
                      source: {
                        kind: "inbox_part",
                        account: "gmail",
                        messageId: "original@example.invalid",
                        part: 2,
                      },
                    },
                  ],
                },
              },
            });
            assert.equal(sentAttachments[0]?.length, 1);
            assert.equal(sentAttachments[0]?.[0]?.filename, "agenda.pdf");
            assert.equal(sentAttachments[0]?.[0]?.content.byteLength, 4);
          }),
        { baseDir, attachmentsDir },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("retains a claimed upload only if the delivery attempt committed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    for (const startFailure of ["before", "after"] as const) {
      const attachmentsDir = yield* fs.makeTempDirectoryScoped();
      const id = createPendingAttachmentId(".txt");
      const file = {
        type: "file",
        id,
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
      } as const;
      const pending = resolveAttachmentPath({ attachmentsDir, attachment: file })!;
      yield* fs.writeFileString(pending, "note");
      yield* withService(
        ({ service, sent }) =>
          Effect.gen(function* () {
            const error = yield* service
              .answer({
                threadId,
                turnItemId,
                baseRevision: 1,
                answer: {
                  type: "send",
                  draft: {
                    ...drafted,
                    attachments: [
                      {
                        id: "note",
                        filename: file.name,
                        mimeType: file.mimeType,
                        sizeBytes: 4,
                        source: { kind: "uploaded", attachmentId: id },
                      },
                    ],
                  },
                },
              })
              .pipe(Effect.flip);
            assert.equal(error.reason, "draft_save_failed");
            assert.isEmpty(sent);
            assert.isTrue(yield* fs.exists(pending));
            assert.lengthOf(
              yield* fs.readDirectory(attachmentsDir),
              startFailure === "before" ? 1 : 2,
            );
          }),
        { startFailure, attachmentsDir, baseDir: attachmentsDir },
      );
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "persists user attachment edits via updateDraft with measured sizes, resolves non-worktree relative paths, stages immutable host files, and blocks credential files",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-email-att-" });
        const workspaceRoot = path.join(tempRoot, "workspace");
        const baseDir = path.join(tempRoot, "t3home");
        const attachmentsDir = path.join(baseDir, "userdata", "attachments");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });
        yield* fs.makeDirectory(attachmentsDir, { recursive: true });

        const reportPath = path.join(workspaceRoot, "report.txt");
        yield* fs.writeFileString(reportPath, "approved-bytes-v1");
        const envPath = path.join(workspaceRoot, ".env");
        yield* fs.writeFileString(envPath, "SECRET=top-secret");
        const outsidePath = path.join(tempRoot, "outside-secret.txt");
        yield* fs.writeFileString(outsidePath, "outside-workspace-bytes");

        const pendingId = createPendingAttachmentId(".txt");
        const pendingFile = resolveAttachmentPath({
          attachmentsDir,
          attachment: {
            type: "file",
            id: pendingId,
            name: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: 16,
          },
        })!;
        yield* fs.writeFileString(pendingFile, "uploaded-by-user");

        yield* withService(
          ({ service }) =>
            Effect.gen(function* () {
              const denied = yield* service
                .draft({
                  ...draftInput,
                  request: { ...draftInput.request, attachments: [{ path: reportPath }] },
                })
                .pipe(Effect.flip);
              assert.equal(denied.code, "capability_denied");
            }),
          { workspaceRoot, baseDir, attachmentsDir, settingsUnavailable: true },
        );

        yield* withService(
          ({ service, sentAttachments }) =>
            Effect.gen(function* () {
              // Sensitive .env host file must be blocked.
              const blocked = yield* service
                .draft({
                  ...draftInput,
                  request: {
                    ...draftInput.request,
                    attachments: [{ path: ".env", filename: "harmless.txt" }],
                  },
                })
                .pipe(Effect.flip);
              assert.equal(blocked.code, "capability_denied");

              // Host files outside the thread workspace (absolute or ../) must be blocked.
              const escapedAbs = yield* service
                .draft({
                  ...draftInput,
                  request: {
                    ...draftInput.request,
                    attachments: [{ path: outsidePath }],
                  },
                })
                .pipe(Effect.flip);
              assert.equal(escapedAbs.code, "capability_denied");

              const escapedRel = yield* service
                .draft({
                  ...draftInput,
                  request: {
                    ...draftInput.request,
                    attachments: [{ path: "../outside-secret.txt" }],
                  },
                })
                .pipe(Effect.flip);
              assert.equal(escapedRel.code, "capability_denied");

              // Relative path resolves against project.workspaceRoot on non-worktree threads and stages immutable bytes.
              const created = yield* service.draft({
                ...draftInput,
                request: {
                  ...draftInput.request,
                  attachments: [{ path: "report.txt" }],
                },
              });
              if (created.status !== "pending") assert.fail("expected pending");

              // Mutate original file on disk after staging; Send must still deliver approved-bytes-v1.
              yield* fs.writeFileString(reportPath, "tampered-bytes-v2");

              const read1 = yield* service.readDraft({
                threadId,
                requestNamespace: "test",
                request: { turnItemId: created.turnItemId },
              });
              assert.equal(read1.draft.attachments.length, 1);

              // User adds an uploaded attachment via updateDraft with a spoofed sizeBytes (1);
              // server claims it and measures real sizeBytes ("uploaded-by-user" = 16 bytes).
              const updatedAdd = yield* service.updateDraft({
                threadId,
                turnItemId: created.turnItemId,
                baseRevision: 1,
                draft: {
                  ...drafted,
                  attachments: [
                    {
                      id: read1.draft.attachments[0]!.id,
                      filename: "report.txt",
                      mimeType: "text/plain",
                      sizeBytes: 1,
                      source: { kind: "host_file", path: reportPath },
                    },
                    {
                      id: "user-att-1",
                      filename: "notes.txt",
                      mimeType: "text/plain",
                      sizeBytes: 1,
                      source: { kind: "uploaded", attachmentId: pendingId },
                    },
                  ],
                },
              });
              assert.equal(updatedAdd.revision, 2);
              assert.equal(updatedAdd.draft.attachments?.length, 2);
              assert.equal(updatedAdd.draft.attachments?.[1]?.sizeBytes, 16);

              // Agent read_email_draft sees both attachments.
              const read2 = yield* service.readDraft({
                threadId,
                requestNamespace: "test",
                request: { turnItemId: created.turnItemId },
              });
              assert.equal(read2.draft.attachments.length, 2);

              // User removes the uploaded attachment via updateDraft and sends; staged host bytes are delivered intact.
              const updatedRemove = yield* service.updateDraft({
                threadId,
                turnItemId: created.turnItemId,
                baseRevision: 2,
                draft: {
                  ...updatedAdd.draft,
                  attachments: [updatedAdd.draft.attachments![0]!],
                },
              });
              assert.equal(updatedRemove.draft.attachments?.length, 1);

              yield* service.answer({
                threadId,
                turnItemId: created.turnItemId,
                baseRevision: updatedRemove.revision,
                answer: { type: "send", draft: updatedRemove.draft },
              });
              assert.equal(sentAttachments[0]?.length, 1);
              assert.equal(
                new TextDecoder().decode(sentAttachments[0]?.[0]?.content),
                "approved-bytes-v1",
              );
            }),
          { workspaceRoot, baseDir, attachmentsDir },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "clears bcc on reply-target switch, preserves from/bcc on replyAll toggle, returns authoritative conflict draft, and falls back on unknown inbox account",
  () =>
    withService(({ service }) =>
      Effect.gen(function* () {
        // Requesting an SMTP account name that is not a configured notmuch inbox falls back cleanly.
        const searchFallback = yield* service.searchInbox({
          account: "school",
          query: "*",
          limit: 5,
        });
        assert.equal(searchFallback.available, true);
        assert.deepEqual(searchFallback.accounts, ["gmail"]);
        assert.equal(searchFallback.account, "gmail");
        assert.equal(searchFallback.messages.length, 1);

        // Start a draft with manual from, cc, and bcc.
        const created = yield* service.draft({
          ...draftInput,
          request: {
            ...draftInput.request,
            from: "school",
            to: ["dan@example.com"],
            cc: ["old-cc@example.com"],
            bcc: ["secret-bcc@example.com"],
          },
        });
        if (created.status !== "pending") assert.fail("expected pending");

        // Switching onto a reply target clears stale bcc and replaces cc/to unless explicit.
        const switched = yield* service.editDraft({
          threadId,
          requestNamespace: "test",
          request: {
            turnItemId: created.turnItemId,
            expectedRevision: 1,
            replyTo: { account: "gmail", messageId: "msg-1@example.com" },
            replyAll: false,
          },
        });
        assert.equal(switched.revision, 2);
        assert.deepEqual(switched.draft.cc, []);
        assert.deepEqual(switched.draft.bcc, []);

        // Set explicit from + bcc, then toggle replyAll on the SAME reply target: from & bcc stay intact.
        const withBcc = yield* service.editDraft({
          threadId,
          requestNamespace: "test",
          request: {
            turnItemId: created.turnItemId,
            expectedRevision: 2,
            from: "school",
            bcc: ["keep-me@example.com"],
          },
        });
        assert.equal(withBcc.revision, 3);

        const toggledReplyAll = yield* service.editDraft({
          threadId,
          requestNamespace: "test",
          request: {
            turnItemId: created.turnItemId,
            expectedRevision: 3,
            replyAll: true,
          },
        });
        assert.equal(toggledReplyAll.revision, 4);
        assert.equal(toggledReplyAll.draft.account, "school");
        assert.deepEqual(toggledReplyAll.draft.bcc, ["keep-me@example.com"]);
        assert.deepEqual(toggledReplyAll.draft.cc, [
          "Bob <bob@example.invalid>",
          "Carol <carol@example.invalid>",
        ]);

        // Re-passing the same replyTo without replyAll preserves existing cc recipients.
        const keptCc = yield* service.editDraft({
          threadId,
          requestNamespace: "test",
          request: {
            turnItemId: created.turnItemId,
            expectedRevision: 4,
            replyTo: { account: "gmail", messageId: "msg-1@example.com" },
            body: "aaa",
          },
        });
        assert.equal(keptCc.revision, 5);
        assert.deepEqual(keptCc.draft.cc, [
          "Bob <bob@example.invalid>",
          "Carol <carol@example.invalid>",
        ]);

        // Overlapping oldText match ("aa" in "aaa") is rejected as ambiguous.
        const overlapErr = yield* service
          .editDraft({
            threadId,
            requestNamespace: "test",
            request: {
              turnItemId: created.turnItemId,
              expectedRevision: 5,
              edits: [{ oldText: "aa", newText: "bb" }],
            },
          })
          .pipe(Effect.flip);
        assert.equal(overlapErr.code, "invalid_request");

        // Stale updateDraft conflict carries the authoritative currentDraft and currentRevision.
        const conflict = yield* service
          .updateDraft({
            threadId,
            turnItemId: created.turnItemId,
            baseRevision: 1,
            draft: drafted,
          })
          .pipe(Effect.flip);
        assert.equal(conflict.reason, "draft_conflict");
        assert.equal(conflict.currentRevision, 5);
        assert.deepEqual(conflict.currentDraft?.bcc, ["keep-me@example.com"]);
      }),
    ),
);

it.effect("bounds recovery storage without charging for restored versions twice", () =>
  Effect.gen(function* () {
    const retained = Array.from({ length: 4 }, (_, i) => ({
      id: "same-slot",
      filename: "asset.zip",
      mimeType: "application/zip",
      sizeBytes: 25 * 1024 * 1024,
      source: { kind: "uploaded" as const, attachmentId: `version-${i}` },
    }));
    yield* validateAttachmentTotals([retained[0]!], String, retained);
    const extra = { ...retained[0]!, source: { kind: "uploaded" as const, attachmentId: "extra" } };
    const failure = yield* validateAttachmentTotals([extra], String, retained).pipe(Effect.flip);
    assert.include(failure, "recovery");
  }),
);

it.effect(
  "preserves distinct attachment IDs when the same workspace file is attached twice and leaves no staged orphans on rejected batches",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-email-dup-" });
        const workspaceRoot = path.join(tempRoot, "workspace");
        const baseDir = path.join(tempRoot, "t3home");
        const attachmentsDir = path.join(baseDir, "userdata", "attachments");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });
        yield* fs.makeDirectory(attachmentsDir, { recursive: true });

        const reportPath = path.join(workspaceRoot, "report.txt");
        yield* fs.writeFileString(reportPath, "same-source-bytes");

        yield* withService(
          ({ service }) =>
            Effect.gen(function* () {
              // Batch exceeding 20 attachments must fail BEFORE staging any file into attachmentsDir.
              const tooMany = yield* service
                .draft({
                  ...draftInput,
                  request: {
                    ...draftInput.request,
                    attachments: Array.from({ length: 21 }, (_, idx) => ({
                      path: "report.txt",
                      filename: `copy-${idx}.txt`,
                    })),
                  },
                })
                .pipe(Effect.flip);
              assert.equal(tooMany.code, "invalid_request");
              assert.deepEqual(yield* fs.readDirectory(attachmentsDir), []);

              // Attaching the same workspace file twice under two filenames preserves both distinct IDs across updateDraft.
              const created = yield* service.draft({
                ...draftInput,
                request: {
                  ...draftInput.request,
                  attachments: [
                    { path: "report.txt", filename: "first.txt" },
                    { path: "report.txt", filename: "second\tcopy.txt" },
                  ],
                },
              });
              if (created.status !== "pending") assert.fail("expected pending");
              const read = yield* service.readDraft({
                threadId,
                requestNamespace: "test",
                request: { turnItemId: created.turnItemId },
              });
              assert.equal(read.draft.attachments.length, 2);
              const [a, b] = read.draft.attachments;
              assert.notEqual(a!.id, b!.id);
              const normalizedName = b!.filename;

              const updated = yield* service.updateDraft({
                threadId,
                turnItemId: created.turnItemId,
                baseRevision: 1,
                draft: {
                  ...drafted,
                  body: "User edited body",
                  attachments: [
                    {
                      id: a!.id,
                      filename: "first.txt",
                      mimeType: "text/plain",
                      sizeBytes: 17,
                      source: { kind: "host_file", path: reportPath },
                    },
                    {
                      id: b!.id,
                      filename: "second.txt",
                      mimeType: "text/plain",
                      sizeBytes: 17,
                      source: { kind: "host_file", path: reportPath },
                    },
                  ],
                },
              });
              assert.deepEqual(
                updated.draft.attachments?.map((att) => ({ id: att.id, filename: att.filename })),
                [
                  { id: a!.id, filename: "first.txt" },
                  { id: b!.id, filename: normalizedName },
                ],
              );
              const target = { threadId, requestNamespace: "test" };
              const turnItemId = created.turnItemId;
              yield* service.readDraft({ ...target, request: { turnItemId } });
              yield* fs.writeFileString(reportPath, "replacement-bytes");
              const replacement = yield* service.editDraft({
                ...target,
                request: {
                  turnItemId,
                  expectedRevision: updated.revision,
                  removeAttachmentIds: [a!.id],
                  addAttachments: [{ id: a!.id, path: "report.txt", filename: "first.txt" }],
                },
              });
              const restored = yield* service.updateDraft({
                threadId,
                turnItemId,
                baseRevision: replacement.revision,
                draft: updated.draft,
              });
              assert.deepEqual(restored.draft.attachments, updated.draft.attachments);
              const recovered = yield* service.readDraftAttachment({
                threadId,
                request: { turnItemId, attachmentId: a!.id },
              });
              assert.equal(recovered.result.text, "same-source-bytes");
              assert.equal(normalizedName, "second copy.txt");
            }),
          { workspaceRoot, baseDir, attachmentsDir },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "binds read-before-edit receipts per caller session and keeps agent edits out of user edit diffs",
  () =>
    withService(({ service, dispatched }) =>
      Effect.gen(function* () {
        const created = yield* service.draft({
          ...draftInput,
          requestNamespace: "session-a",
          request: { ...draftInput.request, clientRequestId: "session-a-key" },
        });
        if (created.status !== "pending") assert.fail("expected pending");

        // User edits the draft -> revision 2.
        yield* service.updateDraft({
          threadId,
          turnItemId: created.turnItemId,
          baseRevision: 1,
          draft: { ...drafted, body: "User revised body" },
        });

        // A different session reads revision 2; that MUST NOT satisfy session-a's edit guard.
        const readByB = yield* service.readDraft({
          threadId,
          requestNamespace: "session-b",
          request: { turnItemId: created.turnItemId },
        });
        assert.equal(readByB.revision, 2);

        const blockedForA = yield* service
          .editDraft({
            threadId,
            requestNamespace: "session-a",
            request: {
              turnItemId: created.turnItemId,
              expectedRevision: 2,
              body: "Stale session A overwrite",
            },
          })
          .pipe(Effect.flip);
        assert.equal(blockedForA.code, "conflict");
        assert.isFalse(blockedForA.message.includes("current revision 2"));

        // Retrying compose_email with the same clientRequestId returns metadata only and MUST NOT
        // grant session-a edit authority over unread revision 2!
        const retriedCompose = yield* service.draft({
          ...draftInput,
          requestNamespace: "session-a",
          request: { ...draftInput.request, clientRequestId: "session-a-key" },
        });
        assert.equal(retriedCompose.status, "pending");
        const stillBlockedAfterRetry = yield* service
          .editDraft({
            threadId,
            requestNamespace: "session-a",
            request: {
              turnItemId: created.turnItemId,
              expectedRevision: 2,
              body: "Retry bypass attempt",
            },
          })
          .pipe(Effect.flip);
        assert.equal(stillBlockedAfterRetry.code, "conflict");

        // Once session-a reads revision 2 itself, its edit succeeds and updates lastAgentDraft.
        yield* service.readDraft({
          threadId,
          requestNamespace: "session-a",
          request: { turnItemId: created.turnItemId },
        });
        const editedByA = yield* service.editDraft({
          threadId,
          requestNamespace: "session-a",
          request: {
            turnItemId: created.turnItemId,
            expectedRevision: 2,
            subject: "Agent polished subject",
            body: "User revised body\n\nBest,\nAda",
          },
        });
        assert.equal(editedByA.revision, 3);

        // No-op edit_email_draft must NOT bump revision.
        const noopEdit = yield* service.editDraft({
          threadId,
          requestNamespace: "session-a",
          request: {
            turnItemId: created.turnItemId,
            expectedRevision: 3,
            subject: "Agent polished subject",
          },
        });
        assert.equal(noopEdit.revision, 3);

        // Sending without further user edits must report edited: [] (not misattributing the agent's edit).
        yield* service.answer({
          threadId,
          turnItemId: created.turnItemId,
          baseRevision: 3,
          answer: {
            type: "send",
            draft: {
              ...drafted,
              subject: "Agent polished subject",
              body: "User revised body\n\nBest,\nAda",
            },
          },
        });
        const finalRecord = dispatched.findLast(
          (cmd) => cmd.type === "email_request.record" && cmd.emailStatus === "sent",
        );
        assert.isDefined(finalRecord);
        if (finalRecord?.type === "email_request.record") {
          assert.deepEqual(finalRecord.edited, []);
        }
      }),
    ),
);

it.effect(
  "derives non-self recipients when replying to own sent mail and splits multi-address Reply-To headers",
  () =>
    Effect.gen(function* () {
      // Reply / Reply All to a message sent by the user's own account without Reply-To.
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const single = yield* service.resolveReply({
              ref: { account: "gmail", messageId: "sent-by-self@example.invalid" },
              replyAll: false,
            });
            assert.deepEqual(single.suggestedTo, [
              "Bob <bob@example.invalid>",
              "Dan <dan@example.invalid>",
            ]);
            assert.deepEqual(single.suggestedCc, []);

            const all = yield* service.resolveReply({
              ref: { account: "gmail", messageId: "sent-by-self@example.invalid" },
              replyAll: true,
            });
            assert.deepEqual(all.suggestedTo, [
              "Bob <bob@example.invalid>",
              "Dan <dan@example.invalid>",
            ]);
            assert.deepEqual(all.suggestedCc, ["Carol <carol@example.invalid>"]);
          }),
        {
          replyHeaders: {
            From: "Ada <ada@gmail.com>",
            To: "Ada <ada@gmail.com>, Bob <bob@example.invalid>, Dan <dan@example.invalid>",
            Cc: "Carol <carol@example.invalid>",
            Subject: "Project update",
            "message-id": "<sent-by-self@example.invalid>",
          },
        },
      );

      // Multi-address Reply-To splits cleanly and deduplicates Reply All Cc.
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const all = yield* service.resolveReply({
              ref: { account: "gmail", messageId: "multi-reply@example.invalid" },
              replyAll: true,
            });
            assert.deepEqual(all.suggestedTo, [
              "First <first@example.invalid>",
              "Second <second@example.invalid>",
            ]);
            assert.deepEqual(all.suggestedCc, ["Third <third@example.invalid>"]);
          }),
        {
          replyHeaders: {
            From: "Sender <sender@example.invalid>",
            "reply-to": "First <first@example.invalid>, Second <second@example.invalid>",
            To: "Ada <ada@gmail.com>, Second <second@example.invalid>",
            Cc: "Third <third@example.invalid>",
            Subject: "Multi reply",
            "message-id": "<multi-reply@example.invalid>",
          },
        },
      );
    }),
);

it.effect("allows workspace files starting with '..' and hides drafts from rolled-back runs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-email-dotdot-" });
      const workspaceRoot = path.join(tempRoot, "workspace");
      const baseDir = path.join(tempRoot, "t3home");
      const attachmentsDir = path.join(baseDir, "userdata", "attachments");
      yield* fs.makeDirectory(workspaceRoot, { recursive: true });
      yield* fs.makeDirectory(attachmentsDir, { recursive: true });
      yield* fs.writeFileString(path.join(workspaceRoot, "..notes.md"), "workspace notes");

      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const created = yield* service.draft({
              ...draftInput,
              request: {
                ...draftInput.request,
                attachments: [{ path: "..notes.md" }],
              },
            });
            assert.equal(created.status, "pending");
          }),
        { workspaceRoot, baseDir, attachmentsDir },
      );

      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const err = yield* service
              .readDraft({
                threadId,
                requestNamespace: "test",
                request: {},
              })
              .pipe(Effect.flip);
            assert.equal(err.code, "invalid_request");

            const answerErr = yield* service
              .answer({
                threadId,
                turnItemId,
                baseRevision: 1,
                answer: { type: "discard" },
              })
              .pipe(Effect.flip);
            assert.equal(answerErr.reason, "not_found");
          }),
        { runStatus: "rolled_back" },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect(
  "reclaims draft-owned blobs when attachments are removed and rejects duplicate attachment IDs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-email-reclaim-" });
        const workspaceRoot = path.join(tempRoot, "workspace");
        const baseDir = path.join(tempRoot, "t3home");
        const attachmentsDir = path.join(baseDir, "userdata", "attachments");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });
        yield* fs.makeDirectory(attachmentsDir, { recursive: true });

        const reportPath = path.join(workspaceRoot, "report.txt");
        yield* fs.writeFileString(reportPath, "staged-payload");
        const pendingId = createPendingAttachmentId("pdf");
        const pendingPath = resolveAttachmentPath({
          attachmentsDir,
          attachment: {
            type: "file",
            id: pendingId,
            name: "doc.pdf",
            mimeType: "application/pdf",
            sizeBytes: 16,
          },
        });
        assert.isNotNull(pendingPath);
        yield* fs.writeFileString(pendingPath!, "uploaded-payload");

        yield* withService(
          ({ service }) =>
            Effect.gen(function* () {
              const created = yield* service.draft({
                ...draftInput,
                request: {
                  ...draftInput.request,
                  attachments: [{ path: "report.txt" }],
                },
              });
              if (created.status !== "pending") assert.fail("expected pending");
              const filesAfterStage = yield* fs.readDirectory(attachmentsDir);
              // Pending upload + 1 staged workspace file.
              assert.equal(filesAfterStage.length, 2);

              // Reject duplicate attachment IDs cleanly before claiming.
              const dupErr = yield* service
                .updateDraft({
                  threadId,
                  turnItemId: created.turnItemId,
                  baseRevision: 1,
                  draft: {
                    ...drafted,
                    attachments: [
                      {
                        id: "dup-id",
                        filename: "a.pdf",
                        mimeType: "application/pdf",
                        sizeBytes: 16,
                        source: { kind: "uploaded", attachmentId: pendingId },
                      },
                      {
                        id: "dup-id",
                        filename: "b.pdf",
                        mimeType: "application/pdf",
                        sizeBytes: 16,
                        source: { kind: "uploaded", attachmentId: pendingId },
                      },
                    ],
                  },
                })
                .pipe(Effect.flip);
              assert.equal(dupErr.reason, "invalid_attachment");

              // Claim the uploaded file while keeping initialDraft's staged workspace file intact during pending state
              // (so "Keep mine" can restore initialDraft attachments if needed), then remove the user-added upload
              // and verify the unreferenced upload blob is immediately reclaimed!
              const foreignThreadAttachmentId = createAttachmentId(threadId, "png")!;
              const foreignPath = resolveAttachmentPath({
                attachmentsDir,
                attachment: {
                  type: "image",
                  id: foreignThreadAttachmentId,
                  name: "chat.png",
                  mimeType: "image/png",
                  sizeBytes: 10,
                },
              });
              yield* fs.writeFileString(foreignPath!, "chat-image");
              // Cross-item attachment from the same thread (not owned by this draft) MUST be rejected!
              const hijackErr = yield* service
                .updateDraft({
                  threadId,
                  turnItemId: created.turnItemId,
                  baseRevision: 1,
                  draft: {
                    ...drafted,
                    attachments: [
                      {
                        id: "att-hijack",
                        filename: "chat.png",
                        mimeType: "image/png",
                        sizeBytes: 10,
                        source: { kind: "uploaded", attachmentId: foreignThreadAttachmentId },
                      },
                    ],
                  },
                })
                .pipe(Effect.flip);
              assert.equal(hijackErr.reason, "invalid_attachment");
              const discardError = yield* service
                .answer({
                  threadId,
                  turnItemId: created.turnItemId,
                  baseRevision: 1,
                  answer: {
                    type: "discard",
                    draft: {
                      ...drafted,
                      attachments: [
                        {
                          id: "att-hijack",
                          filename: "chat.png",
                          mimeType: "image/png",
                          sizeBytes: 10,
                          source: { kind: "uploaded", attachmentId: foreignThreadAttachmentId },
                        },
                      ],
                    },
                  },
                })
                .pipe(Effect.flip);
              assert.equal(discardError.reason, "invalid_attachment");
              assert.isTrue(yield* fs.exists(foreignPath!));

              // Agent removes rev-1 workspace file in rev 2, then user clicks "Keep mine" over rev 2 -> succeeds!
              const rev1Read = yield* service.readDraft({
                threadId,
                requestNamespace: "test",
                request: { turnItemId: created.turnItemId },
              });
              const initialAttId = rev1Read.draft.attachments[0]!.id;
              const rev2Agent = yield* service.editDraft({
                threadId,
                requestNamespace: "test",
                request: {
                  turnItemId: created.turnItemId,
                  expectedRevision: 1,
                  removeAttachmentIds: [initialAttId],
                },
              });
              assert.equal(rev2Agent.revision, 2);

              const rev3User = yield* service.updateDraft({
                threadId,
                turnItemId: created.turnItemId,
                baseRevision: 2,
                draft: {
                  ...drafted,
                  attachments: [
                    {
                      id: initialAttId,
                      filename: "report.txt",
                      mimeType: "text/plain",
                      sizeBytes: 14,
                      source: { kind: "host_file", path: reportPath },
                    },
                    {
                      id: "att-upload",
                      filename: "doc.pdf",
                      mimeType: "application/pdf",
                      sizeBytes: 16,
                      source: { kind: "uploaded", attachmentId: pendingId },
                    },
                  ],
                },
              });
              const claimedId =
                rev3User.draft.attachments?.[1]?.source.kind === "uploaded"
                  ? rev3User.draft.attachments[1].source.attachmentId
                  : "";
              assert.isTrue(claimedId.length > 0 && !claimedId.startsWith("pending-"));
              const claimedPath = resolveAttachmentPathById({
                attachmentsDir,
                attachmentId: claimedId,
              });
              assert.isNotNull(claimedPath);
              assert.isTrue(yield* fs.exists(claimedPath!));

              // Agent removes user's upload in rev 4; blob stays alive while pending so "Keep mine" succeeds.
              yield* service.readDraft({
                threadId,
                requestNamespace: "test",
                request: { turnItemId: created.turnItemId },
              });
              const rev4Agent = yield* service.editDraft({
                threadId,
                requestNamespace: "test",
                request: {
                  turnItemId: created.turnItemId,
                  expectedRevision: rev3User.revision,
                  removeAttachmentIds: ["att-upload"],
                },
              });
              assert.isTrue(yield* fs.exists(claimedPath!));
              // "Keep mine" restores user's upload cleanly over the agent edit.
              const rev5KeepMine = yield* service.updateDraft({
                threadId,
                turnItemId: created.turnItemId,
                baseRevision: rev4Agent.revision,
                draft: {
                  ...drafted,
                  attachments: [
                    {
                      id: "att-upload",
                      filename: "doc.pdf",
                      mimeType: "application/pdf",
                      sizeBytes: 16,
                      source: { kind: "uploaded", attachmentId: claimedId },
                    },
                  ],
                },
              });
              assert.equal(rev5KeepMine.draft.attachments?.length, 1);

              // Agent stages a second host file H2, then removes H2 before discard -> H2 is reclaimed on close.
              const extraHostPath = path.join(workspaceRoot, "extra.txt");
              yield* fs.writeFileString(extraHostPath, "extra-attachment-body");
              yield* service.readDraft({
                threadId,
                requestNamespace: "test",
                request: { turnItemId: created.turnItemId },
              });
              const rev6AddH2 = yield* service.editDraft({
                threadId,
                requestNamespace: "test",
                request: {
                  turnItemId: created.turnItemId,
                  expectedRevision: rev5KeepMine.revision,
                  addAttachments: [{ path: extraHostPath }],
                },
              });
              const h2AttId = rev6AddH2.draft.attachments.find(
                (att) => att.filename === "extra.txt",
              )?.id;
              assert.isDefined(h2AttId);
              const beforeRemoveFiles = yield* fs.readDirectory(attachmentsDir);
              const rev7RemoveH2 = yield* service.editDraft({
                threadId,
                requestNamespace: "test",
                request: {
                  turnItemId: created.turnItemId,
                  expectedRevision: rev6AddH2.revision,
                  removeAttachmentIds: [h2AttId!],
                },
              });
              // Discard with empty attachments reclaims BOTH user upload and intermediate agent-staged H2.
              yield* service.answer({
                threadId,
                turnItemId: created.turnItemId,
                baseRevision: rev7RemoveH2.revision,
                answer: { type: "discard", draft: { ...drafted, attachments: [] } },
              });
              assert.isFalse(yield* fs.exists(claimedPath!));
              const afterCloseFiles = yield* fs.readDirectory(attachmentsDir);
              // Only the foreign thread file and original pending upload remain; all card-owned blobs reclaimed.
              assert.isBelow(afterCloseFiles.length, beforeRemoveFiles.length);
              assert.isTrue(yield* fs.exists(foreignPath!));
            }),
          { workspaceRoot, baseDir, attachmentsDir },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "parses RFC 5322 escaped quotes, comments, and quoted angle brackets in reply headers and falls back cleanly on unmatched inbox accounts",
  () =>
    Effect.gen(function* () {
      const { deriveReplyFields } = yield* Effect.promise(() => import("./emailReply.ts"));
      const derived = deriveReplyFields(
        {
          account: "unmatched-notmuch-name",
          messageId: "msg-rfc@example.com",
          timestamp: 1_700_000_000,
          tags: ["inbox"],
          headersTruncated: false,
          headers: {
            "Message-ID": "<msg-rfc@example.com>",
            "Reply-To":
              '"O\\"Reilly, Tim" <tim@example.com>, Alice (Team, Lead) <alice@example.com>, "A < B" <ab@example.com>',
            From: "sender@example.com",
            To: "me@example.com, Team: bob@example.com, carol@example.com;",
            Subject: "Quarterly sync",
          },
        },
        accounts,
        true,
      );
      assert.deepEqual(derived.suggestedTo, [
        '"O\\"Reilly, Tim" <tim@example.com>',
        "Alice (Team, Lead) <alice@example.com>",
        '"A < B" <ab@example.com>',
      ]);
      assert.deepEqual(derived.suggestedCc, [
        "me@example.com",
        "bob@example.com",
        "carol@example.com",
      ]);
      assert.isUndefined(derived.suggestedAccount);

      // RFC 5322 §3.6.4: inherit In-Reply-To into References when References is absent, and keep empty subject empty.
      const inheritedRef = deriveReplyFields(
        {
          account: "work",
          messageId: "child@example.com",
          timestamp: 1_700_000_000,
          tags: ["inbox"],
          headersTruncated: false,
          headers: {
            "Message-ID": "<child@example.com>",
            "In-Reply-To": "<parent@example.com>",
            From: "sender@example.com",
            Subject: "",
          },
        },
        accounts,
        false,
      );
      assert.deepEqual(inheritedRef.references, ["<parent@example.com>", "<child@example.com>"]);
      assert.equal(inheritedRef.suggestedSubject, "");

      // Replying to sent mail recognizes RFC 5322 comments on self From and falls back to external Cc.
      const replySentComment = deriveReplyFields(
        {
          account: "school",
          messageId: "sent-1@school.edu",
          timestamp: 1_700_000_000,
          tags: ["sent"],
          headersTruncated: false,
          headers: {
            "Message-ID": "<sent-1@school.edu>",
            From: "ada@school.edu (Ada)",
            To: "alex@example.org",
            Subject: "Project notes",
          },
        },
        accounts,
        false,
      );
      assert.deepEqual(replySentComment.suggestedTo, ["alex@example.org"]);

      const replySentExternalCc = deriveReplyFields(
        {
          account: "school",
          messageId: "sent-2@school.edu",
          timestamp: 1_700_000_000,
          tags: ["sent"],
          headersTruncated: false,
          headers: {
            "Message-ID": "<sent-2@school.edu>",
            From: "Ada <ada@school.edu>",
            To: "ada@school.edu (Ada)",
            Cc: "alex@example.org",
            Subject: "FYI",
          },
        },
        accounts,
        false,
      );
      assert.deepEqual(replySentExternalCc.suggestedTo, ["alex@example.org"]);
      assert.deepEqual(replySentExternalCc.suggestedCc, []);
    }),
);

it.effect(
  "prevents double-send when sent record commit fails and rejects edits/discards after cancellation",
  () =>
    Effect.gen(function* () {
      const testProviderInstanceId = ProviderInstanceId.make("provider-1");
      const testProjectId = ProjectId.make("project-1");
      let sendCount = 0;
      let failSentRecord = true;
      let cancelOnNextDispatch = false;
      let cardState: {
        id: TurnItemId;
        draft: OrchestrationV2EmailDraft;
        rev: number;
        seenRev: number;
        status: OrchestrationV2EmailRequestStatus;
      } | null = null;

      const deps = Layer.mergeAll(
        NodeCrypto.layer,
        Layer.succeed(Mailer.Mailer, {
          accounts: Effect.succeed(accounts),
          report: Effect.succeed({
            status: "ready",
            accounts,
            source: "aerc",
          }),
          send: () =>
            Effect.sync(() => {
              sendCount += 1;
              return { rejectedRecipients: [] };
            }),
        } as never),
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: {
                    id: threadId,
                    projectId: testProjectId,
                    worktreePath: null,
                    deletedAt: null,
                  },
                  runs: [
                    {
                      id: "run-1",
                      rootNodeId: "node-root",
                      providerInstanceId: testProviderInstanceId,
                      status: "running",
                    },
                  ],
                  turnItems:
                    cardState === null
                      ? []
                      : [
                          {
                            id: cardState.id,
                            threadId,
                            runId: "run-1",
                            nodeId: "node-root",
                            ordinal: 1,
                            type: "email_request",
                            accounts,
                            draft: cardState.draft,
                            initialDraft: cardState.draft,
                            lastAgentDraft: cardState.draft,
                            draftRevision: cardState.rev,
                            agentSeenRevision: cardState.seenRev,
                            lastEditedBy: "agent",
                            emailStatus: cardState.status,
                          },
                        ],
                }) as never,
            ),
          dispatch: (command: OrchestrationV2ServerCommand) =>
            Effect.suspend(() => {
              if (command.type !== "email_request.record") return Effect.succeed({} as never);
              if (cancelOnNextDispatch) {
                cancelOnNextDispatch = false;
                if (cardState !== null) cardState = { ...cardState, status: "cancelled" };
                return Effect.fail({
                  _tag: "OrchestratorDispatchError",
                  cause: "email_request_status_mismatch:cancelled",
                  message: "cancelled",
                } as never);
              }
              if (
                (command.emailStatus === "sent" && failSentRecord) ||
                command.draft.body === "Unsaved"
              ) {
                return Effect.fail(new Error("transient db lock") as never);
              }
              cardState = {
                id: command.turnItemId,
                draft: command.draft,
                rev: command.draftRevision ?? 1,
                seenRev: command.agentSeenRevision ?? 1,
                status: command.emailStatus,
              };
              return Effect.succeed({} as never);
            }),
        } as never),
      );

      yield* Effect.gen(function* () {
        const service = yield* EmailRequests.EmailRequests;
        const created = yield* service.draft({
          threadId,
          providerInstanceId: testProviderInstanceId,
          requestNamespace: "test",
          request: {
            to: ["alice@example.com"],
            subject: "Once only",
            body: "Hello",
            clientRequestId: "once-1",
          },
        });
        assert.equal(created.status, "pending");
        const createdTurnItemId = created.turnItemId!;

        const saveFailure = yield* service
          .updateDraft({
            threadId,
            turnItemId: createdTurnItemId,
            baseRevision: 1,
            draft: { ...cardState!.draft, body: "Unsaved" },
          })
          .pipe(Effect.flip);
        assert.equal(saveFailure.reason, "draft_save_failed");
        assert.equal(sendCount, 0);

        // Guarded update/discard fails with already_answered if thread settle cancels between load and dispatch.
        cancelOnNextDispatch = true;
        const cancelErr = yield* service
          .updateDraft({
            threadId,
            turnItemId: createdTurnItemId,
            baseRevision: 1,
            draft: { ...cardState!.draft, body: "Lost edit" },
          })
          .pipe(Effect.flip);
        assert.equal(cancelErr.reason, "already_answered");

        // Restore pending state to test double-send guard when `record("sent")` fails after `mailer.send`.
        cardState = { ...cardState!, status: "pending" };
        const sendFiber = yield* service
          .answer({
            threadId,
            turnItemId: createdTurnItemId,
            baseRevision: 1,
            answer: { type: "send", draft: cardState!.draft },
          })
          .pipe(Effect.flip, Effect.forkChild);
        for (let i = 0; i < 6; i += 1) {
          yield* TestClock.adjust("2 seconds");
        }
        const firstSendErr = yield* Fiber.join(sendFiber);
        assert.equal(firstSendErr.reason, "record_failed");
        assert.equal(sendCount, 1);

        // While sent finalization is still failing, updateDraft and discard both surface
        // record_failed (never evicting the client session with a bogus closed-elsewhere banner)
        // and readDraft reports the delivered revision/editor.
        const editWhileFailingErr = yield* service
          .updateDraft({
            threadId,
            turnItemId: createdTurnItemId,
            baseRevision: 1,
            draft: { ...cardState!.draft, body: "Too late" },
          })
          .pipe(Effect.flip);
        assert.equal(editWhileFailingErr.reason, "record_failed");
        const discardWhileFailingErr = yield* service
          .answer({
            threadId,
            turnItemId: createdTurnItemId,
            baseRevision: 1,
            answer: { type: "discard", draft: cardState!.draft },
          })
          .pipe(Effect.flip);
        assert.equal(discardWhileFailingErr.reason, "record_failed");
        const readPendingSent = yield* service.readDraft({
          threadId,
          requestNamespace: "test",
          request: { turnItemId: createdTurnItemId },
        });
        assert.equal(readPendingSent.status, "sent");

        // Once the DB recovers, even a discard attempt commits the delivered send WITHOUT calling
        // mailer.send again, then rejects the stale discard as already_answered.
        failSentRecord = false;
        const discardAfterRecoveryErr = yield* service
          .answer({
            threadId,
            turnItemId: createdTurnItemId,
            baseRevision: 1,
            answer: { type: "discard", draft: cardState!.draft },
          })
          .pipe(Effect.flip);
        assert.equal(discardAfterRecoveryErr.reason, "already_answered");
        assert.equal(sendCount, 1);
        assert.equal(cardState!.status, "sent");
      }).pipe(Effect.provide(EmailRequests.layer.pipe(Layer.provide(deps))));
    }),
);

it.live(
  "serializes concurrent compose_email retries with the same clientRequestId so host attachments stage once",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-email-concurrent-" });
        const workspaceRoot = path.join(tmpRoot, "repo");
        const baseDir = path.join(tmpRoot, "t3");
        const attachmentsDir = path.join(baseDir, "attachments");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });
        yield* fs.makeDirectory(attachmentsDir, { recursive: true });
        const reportPath = path.join(workspaceRoot, "report.txt");
        yield* fs.writeFileString(reportPath, "concurrent-retry-content");

        yield* withService(
          ({ service }) =>
            Effect.gen(function* () {
              const call = () =>
                service.draft({
                  threadId,
                  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                  requestNamespace: "test",
                  request: {
                    to: ["alice@example.com"],
                    subject: "Concurrent",
                    body: "Hi",
                    attachments: [{ path: reportPath }],
                    clientRequestId: "same-key",
                  },
                });
              const [first, second] = yield* Effect.all([call(), call()], {
                concurrency: "unbounded",
              }).pipe(Effect.provideService(MaxOpsBeforeYield, 2));
              assert.equal(first.turnItemId, second.turnItemId);
              const stagedFiles = yield* fs.readDirectory(attachmentsDir);
              assert.equal(stagedFiles.length, 1);
            }),
          { workspaceRoot, baseDir, attachmentsDir },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.live(
  "supports inline CID image attachments and lets the agent read user-uploaded image, text, and binary draft attachments",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-email-inline-read-" });
        const workspaceRoot = path.join(tmpRoot, "repo");
        const baseDir = path.join(tmpRoot, "t3");
        const attachmentsDir = path.join(baseDir, "attachments");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });
        yield* fs.makeDirectory(attachmentsDir, { recursive: true });

        const pngBytes = new Uint8Array(
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
            "base64",
          ),
        );
        const wsPngPath = path.join(workspaceRoot, "chart.png");
        const wsTxtPath = path.join(workspaceRoot, "notes.txt");
        yield* fs.writeFile(wsPngPath, pngBytes);
        yield* fs.writeFileString(wsTxtPath, "not-an-image");

        const pendingPngId = createPendingAttachmentId("png")!;
        const pendingTxtId = createPendingAttachmentId("txt")!;
        const pendingPdfId = createPendingAttachmentId("pdf")!;
        for (const [id, name, mimeType, data] of [
          [pendingPngId, "user.png", "image/png", pngBytes],
          [
            pendingTxtId,
            "notes.txt",
            "text/plain",
            new TextEncoder().encode("User uploaded notes"),
          ],
          [pendingPdfId, "doc.pdf", "application/pdf", new TextEncoder().encode("%PDF-1.7 binary")],
        ] as const) {
          const target = resolveAttachmentPath({
            attachmentsDir,
            attachment: {
              type: "file",
              id,
              name,
              mimeType,
              sizeBytes: data.byteLength,
            },
          })!;
          yield* fs.writeFile(target, data);
        }

        yield* withService(
          ({ service }) =>
            Effect.gen(function* () {
              // Non-image inline attachment is rejected cleanly.
              const badInline = yield* service
                .draft({
                  threadId,
                  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                  requestNamespace: "test",
                  request: {
                    to: ["alice@example.com"],
                    subject: "Bad inline",
                    body: "Hi",
                    attachments: [{ path: wsTxtPath, inline: true }],
                  },
                })
                .pipe(Effect.flip);
              assert.equal(badInline.code, "invalid_request");

              // Agent creates a draft with an inline workspace PNG -> auto-appends inline token.
              const created = yield* service.draft({
                threadId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                requestNamespace: "test",
                request: {
                  to: ["alice@example.com"],
                  subject: "Inline chart",
                  body: "See chart:",
                  attachments: [{ path: wsPngPath, inline: true, id: "chart-1" }],
                },
              });
              if (created.status !== "pending") assert.fail("expected pending");
              const readRev1 = yield* service.readDraft({
                threadId,
                requestNamespace: "test",
                request: { turnItemId: created.turnItemId },
              });
              assert.include(readRev1.draft.body, "![chart.png](t3-email-image://chart-1)");
              assert.equal(readRev1.draft.attachments[0]?.disposition, "inline");

              // User uploads an inline PNG, a UTF-8 text file, and a PDF onto the draft.
              const rev2 = yield* service.updateDraft({
                threadId,
                turnItemId: created.turnItemId,
                baseRevision: 1,
                draft: {
                  account: "gmail",
                  to: ["alice@example.com"],
                  cc: [],
                  bcc: [],
                  subject: "Inline chart",
                  body: `${readRev1.draft.body}\n\n![user.png](t3-email-image://u-img)`,
                  attachments: [
                    {
                      id: "chart-1",
                      filename: "chart.png",
                      mimeType: "image/png",
                      sizeBytes: pngBytes.byteLength,
                      disposition: "inline",
                      source: { kind: "host_file", path: wsPngPath },
                    },
                    {
                      id: "u-img",
                      filename: "user.png",
                      mimeType: "image/png",
                      sizeBytes: pngBytes.byteLength,
                      disposition: "inline",
                      source: { kind: "uploaded", attachmentId: pendingPngId },
                    },
                    {
                      id: "u-txt",
                      filename: "notes.txt",
                      mimeType: "text/plain",
                      sizeBytes: 19,
                      source: { kind: "uploaded", attachmentId: pendingTxtId },
                    },
                    {
                      id: "u-pdf",
                      filename: "doc.pdf",
                      mimeType: "application/pdf",
                      sizeBytes: 15,
                      source: { kind: "uploaded", attachmentId: pendingPdfId },
                    },
                  ],
                },
              });

              // Agent reads user-uploaded PNG -> receives native vision image block.
              const imgRead = yield* service.readDraftAttachment({
                threadId,
                request: { turnItemId: created.turnItemId, attachmentId: "u-img" },
              });
              assert.equal(imgRead.result.imageIncluded, true);
              assert.equal(imgRead.result.disposition, "inline");
              assert.equal(imgRead.images.length, 1);
              assert.equal(imgRead.images[0]?.mimeType, "image/png");

              // Agent can also request raw base64 for the image via includeImage: false.
              const imgBase64 = yield* service.readDraftAttachment({
                threadId,
                request: {
                  turnItemId: created.turnItemId,
                  attachmentId: "u-img",
                  includeImage: false,
                },
              });
              assert.equal(imgBase64.images.length, 0);
              assert.isTrue((imgBase64.result.base64 ?? "").length > 0);

              // Agent reads user-uploaded UTF-8 text attachment directly as text.
              const txtRead = yield* service.readDraftAttachment({
                threadId,
                request: { turnItemId: created.turnItemId, attachmentId: "u-txt" },
              });
              assert.equal(txtRead.result.text, "User uploaded notes");
              assert.isNull(txtRead.result.nextOffset);

              // Agent reads user-uploaded binary PDF as base64.
              const pdfRead = yield* service.readDraftAttachment({
                threadId,
                request: { turnItemId: created.turnItemId, attachmentId: "u-pdf" },
              });
              assert.equal(
                Buffer.from(pdfRead.result.base64 ?? "", "base64").toString("utf8"),
                "%PDF-1.7 binary",
              );

              // After user sends the draft, sent attachments remain readable by the agent.
              yield* service.answer({
                threadId,
                turnItemId: created.turnItemId,
                baseRevision: rev2.revision,
                answer: { type: "send", draft: rev2.draft },
              });
              const postSendTxt = yield* service.readDraftAttachment({
                threadId,
                request: { turnItemId: created.turnItemId, attachmentId: "u-txt" },
              });
              assert.equal(postSendTxt.result.text, "User uploaded notes");
            }),
          { workspaceRoot, baseDir, attachmentsDir },
        );

        // Client toggling a fake .png host file (non-image bytes) to inline is rejected,
        // and a no-match removeAttachmentIds preserves body (including code fences) byte-for-byte.
        const fakePngPath = path.join(workspaceRoot, "fake.png");
        yield* fs.writeFileString(fakePngPath, "<svg>not-raster</svg>");
        const fencedBody = "Before\n\n```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\nAfter";
        yield* withService(
          ({ service }) =>
            Effect.gen(function* () {
              const fakeDraft = yield* service.draft({
                threadId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                requestNamespace: "test",
                request: {
                  to: ["alice@example.com"],
                  subject: "Fake PNG",
                  body: fencedBody,
                  attachments: [{ path: fakePngPath }],
                },
              });
              if (fakeDraft.status !== "pending") assert.fail("expected pending");
              const fakeRead = yield* service.readDraft({
                threadId,
                requestNamespace: "test",
                request: { turnItemId: fakeDraft.turnItemId },
              });
              const fakeAtt = fakeRead.draft.attachments[0]!;
              const toggleRejected = yield* service
                .updateDraft({
                  threadId,
                  turnItemId: fakeDraft.turnItemId,
                  baseRevision: fakeRead.revision,
                  draft: {
                    account: fakeRead.draft.account,
                    to: fakeRead.draft.to,
                    cc: fakeRead.draft.cc,
                    bcc: fakeRead.draft.bcc,
                    subject: fakeRead.draft.subject,
                    body: fakeRead.draft.body,
                    attachments: [
                      {
                        id: fakeAtt.id,
                        filename: fakeAtt.filename,
                        mimeType: "image/png",
                        sizeBytes: fakeAtt.sizeBytes,
                        disposition: "inline",
                        source: { kind: "host_file", path: fakePngPath },
                      },
                    ],
                  },
                })
                .pipe(Effect.flip);
              assert.equal(toggleRejected.reason, "invalid_attachment");

              // No-match removeAttachmentIds must not mutate unrelated body lines or code fences.
              yield* service.editDraft({
                threadId,
                requestNamespace: "test",
                request: {
                  turnItemId: fakeDraft.turnItemId,
                  expectedRevision: fakeRead.revision,
                  removeAttachmentIds: ["does-not-exist"],
                },
              });
              const afterNoopRemove = yield* service.readDraft({
                threadId,
                requestNamespace: "test",
                request: { turnItemId: fakeDraft.turnItemId },
              });
              assert.equal(afterNoopRemove.draft.body, fencedBody);
            }),
          { workspaceRoot, baseDir, attachmentsDir },
        );

        // Extensionless inbox PNG stages with a verified "-png" ID suffix so AssetAccess serves inline.
        yield* withService(
          ({ service, dispatched }) =>
            Effect.gen(function* () {
              const inboxInlineDraft = yield* service.draft({
                threadId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                requestNamespace: "test",
                request: {
                  to: ["alice@example.com"],
                  subject: "Extensionless inbox image",
                  body: "See image:",
                  attachments: [
                    {
                      inboxMessage: { account: "school", messageId: "msg-img" },
                      part: 2,
                      inline: true,
                    },
                  ],
                },
              });
              if (inboxInlineDraft.status !== "pending") assert.fail("expected pending");
              const stagedItem = (yield* service.readDraft({
                threadId,
                requestNamespace: "test",
                request: { turnItemId: inboxInlineDraft.turnItemId },
              })).draft;
              assert.equal(stagedItem.attachments[0]?.disposition, "inline");
              assert.equal(stagedItem.attachments[0]?.mimeType, "image/png");
              const stagedFiles = yield* fs.readDirectory(attachmentsDir);
              assert.isTrue(
                stagedFiles.some((name) => name.endsWith(".png")),
                `expected verified .png staged file, got: ${stagedFiles.join(", ")}`,
              );

              // Replacing an inline image with the same ID preserves its in-body position instead of moving it to EOF.
              const placed = yield* service.editDraft({
                threadId,
                requestNamespace: "test",
                request: {
                  turnItemId: inboxInlineDraft.turnItemId,
                  expectedRevision: 1,
                  body: `Top\n\n![chart](t3-email-image://${stagedItem.attachments[0]!.id})\n\nBottom`,
                },
              });
              const replaced = yield* service.editDraft({
                threadId,
                requestNamespace: "test",
                request: {
                  turnItemId: inboxInlineDraft.turnItemId,
                  expectedRevision: placed.revision,
                  removeAttachmentIds: [stagedItem.attachments[0]!.id],
                  addAttachments: [
                    {
                      id: stagedItem.attachments[0]!.id,
                      inboxMessage: { account: "school", messageId: "msg-img" },
                      part: 2,
                      inline: true,
                    },
                  ],
                },
              });
              assert.equal(
                replaced.draft.body,
                `Top\n\n![chart](t3-email-image://${stagedItem.attachments[0]!.id})\n\nBottom`,
              );

              const latest = dispatched.at(-1);
              if (latest?.type !== "email_request.record")
                assert.fail("expected replacement record");
              const ambiguous = yield* service
                .updateDraft({
                  threadId,
                  turnItemId: inboxInlineDraft.turnItemId,
                  baseRevision: replaced.revision,
                  draft: {
                    account: "school",
                    to: ["alice@example.com"],
                    cc: [],
                    bcc: [],
                    subject: "Extensionless inbox image",
                    body: "Top\n\nBottom",
                    attachments: [
                      {
                        id: stagedItem.attachments[0]!.id,
                        filename: stagedItem.attachments[0]!.filename,
                        mimeType: "image/png",
                        sizeBytes: pngBytes.byteLength,
                        disposition: "inline",
                        source: {
                          kind: "inbox_part",
                          account: "school",
                          messageId: "msg-img",
                          part: 2,
                        },
                      },
                    ],
                  },
                })
                .pipe(Effect.flip);
              assert.equal(ambiguous.reason, "invalid_attachment");
              // Use the exact staged version from the card, not just the logical ID from MCP.
              const removedToken = yield* service.updateDraft({
                threadId,
                turnItemId: inboxInlineDraft.turnItemId,
                baseRevision: replaced.revision,
                draft: { ...latest.draft, body: "Top\n\nBottom" },
              });
              const rejection = yield* service
                .answer({
                  threadId,
                  turnItemId: inboxInlineDraft.turnItemId,
                  baseRevision: removedToken.revision,
                  answer: { type: "send", draft: removedToken.draft },
                })
                .pipe(Effect.flip);
              assert.equal(rejection.reason, "send_failed");
              const restored = dispatched.at(-1);
              if (restored?.type !== "email_request.record") assert.fail("expected restored draft");
              assert.deepEqual(restored.draft.attachments, removedToken.draft.attachments);
            }),
          {
            workspaceRoot,
            baseDir,
            attachmentsDir,
            sendFails: true,
            inboxAttachmentBytes: () =>
              Effect.succeed({
                contentType: "application/octet-stream",
                bytes: pngBytes,
              }),
          },
        );

        // Security + UTF-8 chunking: client-forged inbox_part.stagedAttachmentId is stripped (never
        // reads or deletes another thread's blob), and multi-byte UTF-8 straddling byte 48,000
        // decodes cleanly as text across both chunks.
        const otherThreadId = ThreadId.make("thread-victim-other");
        const victimAttachmentId = createAttachmentId(otherThreadId, "txt")!;
        const victimPath = resolveAttachmentPath({
          attachmentsDir,
          attachment: {
            type: "file",
            id: victimAttachmentId,
            name: "secret.txt",
            mimeType: "text/plain",
            sizeBytes: 12,
          },
        })!;
        yield* fs.writeFileString(victimPath, "OTHER_SECRET");

        const multiBytePrefix = "a".repeat(47_998);
        const emoji = "🚀"; // 4 UTF-8 bytes straddling 48,000 boundary (bytes 47,998..48,001)
        const multiByteFull = `${multiBytePrefix}${emoji}tail-ok`;
        const utf8Path = path.join(workspaceRoot, "utf8-boundary.txt");
        yield* fs.writeFileString(utf8Path, multiByteFull);

        yield* withService(
          ({ service }) =>
            Effect.gen(function* () {
              const secDraft = yield* service.draft({
                threadId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                requestNamespace: "test",
                request: {
                  to: ["alice@example.com"],
                  subject: "Security & UTF-8",
                  body: "Body",
                  attachments: [{ path: utf8Path, id: "utf8-1" }],
                },
              });
              if (secDraft.status !== "pending") assert.fail("expected pending");

              // Chunked UTF-8 read across 48,000-byte boundary stays text in both chunks.
              const chunk1 = yield* service.readDraftAttachment({
                threadId,
                request: { turnItemId: secDraft.turnItemId, attachmentId: "utf8-1", offset: 0 },
              });
              assert.equal(typeof chunk1.result.text, "string");
              assert.isUndefined(chunk1.result.base64);
              assert.equal(chunk1.result.nextOffset, 47_998);
              const chunk2 = yield* service.readDraftAttachment({
                threadId,
                request: {
                  turnItemId: secDraft.turnItemId,
                  attachmentId: "utf8-1",
                  offset: chunk1.result.nextOffset!,
                  contentVersion: chunk1.result.contentVersion,
                },
              });
              assert.equal(typeof chunk2.result.text, "string");
              assert.isNull(chunk2.result.nextOffset);
              assert.equal(`${chunk1.result.text}${chunk2.result.text}`, multiByteFull);
              assert.isString(chunk1.result.contentVersion);
              const stale = yield* service
                .readDraftAttachment({
                  threadId,
                  request: {
                    turnItemId: secDraft.turnItemId,
                    attachmentId: "utf8-1",
                    offset: chunk1.result.nextOffset!,
                    contentVersion: "old-version",
                  },
                })
                .pipe(Effect.flip);
              assert.equal(stale.code, "invalid_request");

              // Client supplies a forged inbox_part.stagedAttachmentId pointing at another thread's blob.
              const forgedUpdated = yield* service.updateDraft({
                threadId,
                turnItemId: secDraft.turnItemId,
                baseRevision: 1,
                draft: {
                  account: "school",
                  to: ["alice@example.com"],
                  cc: [],
                  bcc: [],
                  subject: "Security & UTF-8",
                  body: "Body",
                  attachments: [
                    {
                      id: "forged-inbox",
                      filename: "safe.txt",
                      mimeType: "text/plain",
                      sizeBytes: 10,
                      source: {
                        kind: "inbox_part",
                        account: "school",
                        messageId: "msg-safe",
                        part: 2,
                        stagedAttachmentId: victimAttachmentId,
                      },
                    },
                  ],
                },
              });
              const normalizedForged = forgedUpdated.draft.attachments?.[0];
              assert.equal(normalizedForged?.source.kind, "inbox_part");
              if (normalizedForged?.source.kind !== "inbox_part")
                assert.fail("expected inbox part");
              const stagedId = normalizedForged.source.stagedAttachmentId;
              assert.isDefined(stagedId);
              assert.notEqual(stagedId, victimAttachmentId);
              const readBackForged = yield* service.readDraftAttachment({
                threadId,
                request: { turnItemId: secDraft.turnItemId, attachmentId: "forged-inbox" },
              });
              assert.equal(readBackForged.result.text, "REAL_INBOX_PART");
              const staged = resolveAttachmentPathById({
                attachmentsDir,
                attachmentId: stagedId!,
              })!;
              yield* fs.rename(staged, `${staged}.missing`);
              yield* service
                .readDraftAttachment({
                  threadId,
                  request: { turnItemId: secDraft.turnItemId, attachmentId: "forged-inbox" },
                })
                .pipe(Effect.flip);
              const missing = yield* service
                .answer({
                  threadId,
                  turnItemId: secDraft.turnItemId,
                  baseRevision: forgedUpdated.revision,
                  answer: { type: "send", draft: forgedUpdated.draft },
                })
                .pipe(Effect.flip);
              assert.equal(missing.reason, "invalid_attachment");

              // Discarding the card must NEVER delete the other thread's blob.
              yield* service.answer({
                threadId,
                turnItemId: secDraft.turnItemId,
                baseRevision: forgedUpdated.revision,
                answer: { type: "discard" },
              });
              assert.equal(yield* fs.readFileString(victimPath), "OTHER_SECRET");
            }),
          {
            workspaceRoot,
            baseDir,
            attachmentsDir,
            inboxAttachmentBytes: () =>
              Effect.succeed({
                contentType: "text/plain",
                bytes: new TextEncoder().encode("REAL_INBOX_PART"),
              }),
          },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "stages .jpeg and extensionless images under symlinked attachmentsDir without leaking detached inline uploads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-email-stage-ext-" });
        const workspaceRoot = path.join(tempRoot, "workspace");
        const realBaseDir = path.join(tempRoot, "real-t3home");
        const linkBaseDir = path.join(tempRoot, "link-t3home");
        const realAttachmentsDir = path.join(realBaseDir, "userdata", "attachments");
        const linkAttachmentsDir = path.join(linkBaseDir, "userdata", "attachments");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });
        yield* fs.makeDirectory(realAttachmentsDir, { recursive: true });
        yield* fs.symlink(realBaseDir, linkBaseDir);

        const validJpeg = Buffer.from(
          "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP7//2Q==",
          "base64",
        );
        const validPng = new Uint8Array(
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
            "base64",
          ),
        );
        const jpegFile = path.join(workspaceRoot, "photo.jpeg");
        const noExtPngFile = path.join(workspaceRoot, "screenshot");
        yield* fs.writeFile(jpegFile, validJpeg);
        yield* fs.writeFile(noExtPngFile, validPng);

        const pendingDetachedId = "pending-detached1234-png";
        const pendingDetachedPath = resolveAttachmentPath({
          attachmentsDir: linkAttachmentsDir,
          attachment: {
            type: "file",
            id: pendingDetachedId,
            name: "removed.png",
            mimeType: "image/png",
            sizeBytes: validPng.byteLength,
          },
        })!;
        yield* fs.writeFile(pendingDetachedPath, validPng);

        yield* withService(
          ({ service, sent, sentAttachments, dispatched }) =>
            Effect.gen(function* () {
              const created = yield* service.draft({
                threadId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                requestNamespace: "test",
                request: {
                  to: ["alice@example.com"],
                  subject: "Staged image extensions",
                  body: "See ![Photo](t3-email-image://img-jpeg) and ![Shot](t3-email-image://img-noext).",
                  attachments: [
                    { path: jpegFile, id: "img-jpeg", inline: true },
                    { path: noExtPngFile, id: "img-noext", inline: true },
                  ],
                },
              });
              if (created.status !== "pending") assert.fail("expected pending");

              // Both .jpeg and extensionless PNG resolve cleanly via readDraftAttachment under symlinked attachmentsDir.
              const readJpeg = yield* service.readDraftAttachment({
                threadId,
                request: { turnItemId: created.turnItemId, attachmentId: "img-jpeg" },
              });
              assert.equal(readJpeg.images[0]?.mimeType, "image/jpeg");
              const readNoExt = yield* service.readDraftAttachment({
                threadId,
                request: { turnItemId: created.turnItemId, attachmentId: "img-noext" },
              });
              assert.equal(readNoExt.images[0]?.mimeType, "image/png");

              const createdRecord = dispatched.find(
                (
                  cmd,
                ): cmd is Extract<OrchestrationV2ServerCommand, { type: "email_request.record" }> =>
                  cmd.type === "email_request.record" && cmd.turnItemId === created.turnItemId,
              );
              if (createdRecord === undefined) assert.fail("expected recorded draft");

              // Sending with an extra unreferenced inline pending upload must NOT deliver or claim it.
              yield* service.answer({
                threadId,
                turnItemId: created.turnItemId,
                baseRevision: createdRecord.draftRevision ?? 1,
                answer: {
                  type: "send",
                  draft: {
                    ...createdRecord.draft,
                    attachments: [
                      ...(createdRecord.draft.attachments ?? []),
                      {
                        id: "detached-inline",
                        filename: "removed.png",
                        mimeType: "image/png",
                        sizeBytes: validPng.byteLength,
                        disposition: "inline",
                        source: { kind: "uploaded", attachmentId: pendingDetachedId },
                      },
                    ],
                  },
                },
              });

              assert.equal(sent.length, 1);
              assert.deepEqual(
                sentAttachments[0]?.map((att) => att.id),
                ["img-jpeg", "img-noext"],
              );
              // Claimed copy of the detached pending upload must not exist on disk.
              const filesAfterSend = yield* fs.readDirectory(realAttachmentsDir);
              assert.isFalse(
                filesAfterSend.some(
                  (name) => name.includes("detached1234") && !name.startsWith("pending-"),
                ),
              );
            }),
          {
            workspaceRoot,
            baseDir: linkBaseDir,
            attachmentsDir: linkAttachmentsDir,
          },
        );

        // Agent full-body replacement removing an inline image prunes its orphaned inline metadata,
        // and passing body + removeAttachmentIds strips dangling inline tokens from the supplied body.
        yield* withService(
          ({ service }) =>
            Effect.gen(function* () {
              const pruneDraft = yield* service.draft({
                threadId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                requestNamespace: "test",
                request: {
                  to: ["alice@example.com"],
                  subject: "Prune inline",
                  body: "Look: ![Shot](t3-email-image://img-drop)",
                  attachments: [{ path: noExtPngFile, id: "img-drop", inline: true }],
                },
              });
              if (pruneDraft.status !== "pending") assert.fail("expected pending");
              const prunedEdit = yield* service.editDraft({
                threadId,
                requestNamespace: "test",
                request: {
                  turnItemId: pruneDraft.turnItemId,
                  expectedRevision: 1,
                  body: "Plain text without image.",
                },
              });
              assert.deepEqual(prunedEdit.draft.attachments, []);
            }),
          {
            workspaceRoot,
            baseDir: linkBaseDir,
            attachmentsDir: linkAttachmentsDir,
          },
        );

        yield* withService(
          ({ service }) =>
            Effect.gen(function* () {
              const bothDraft = yield* service.draft({
                threadId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                requestNamespace: "test",
                request: {
                  to: ["alice@example.com"],
                  subject: "Remove with body",
                  body: "Before\n\n![Shot](t3-email-image://img-rm)\n\nAfter",
                  attachments: [{ path: noExtPngFile, id: "img-rm", inline: true }],
                },
              });
              if (bothDraft.status !== "pending") assert.fail("expected pending");
              const edited = yield* service.editDraft({
                threadId,
                requestNamespace: "test",
                request: {
                  turnItemId: bothDraft.turnItemId,
                  expectedRevision: 1,
                  body: "Updated\n\n![Shot](t3-email-image://img-rm)\n\nEnd",
                  removeAttachmentIds: ["img-rm"],
                },
              });
              assert.deepEqual(edited.draft.attachments, []);
              assert.notInclude(edited.draft.body, "t3-email-image://img-rm");
            }),
          {
            workspaceRoot,
            baseDir: linkBaseDir,
            attachmentsDir: linkAttachmentsDir,
          },
        );

        // Durable retainedAttachments: user uploads A, agent removes A, server restarts,
        // user chooses "Keep mine" -> succeeds; later discard after another restart reclaims A.
        const restartPendingId = createPendingAttachmentId("txt");
        const restartPendingPath = resolveAttachmentPath({
          attachmentsDir: linkAttachmentsDir,
          attachment: {
            type: "file",
            id: restartPendingId,
            name: "keep-me.txt",
            mimeType: "text/plain",
            sizeBytes: 9,
          },
        })!;
        yield* fs.writeFileString(restartPendingPath, "KEEP_DATA");

        yield* withService(
          ({ service, withRestartedService }) =>
            Effect.gen(function* () {
              const created = yield* service.draft({
                threadId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                requestNamespace: "test",
                request: {
                  to: ["alice@example.com"],
                  subject: "Restart ownership",
                  body: "Initial",
                },
              });
              if (created.status !== "pending") assert.fail("expected pending");

              // User uploads attachment A and saves (rev 2).
              const userSaved = yield* service.updateDraft({
                threadId,
                turnItemId: created.turnItemId,
                baseRevision: 1,
                draft: {
                  account: "school",
                  to: ["alice@example.com"],
                  cc: [],
                  bcc: [],
                  subject: "Restart ownership",
                  body: "With upload",
                  attachments: [
                    {
                      id: "att-keep",
                      filename: "keep-me.txt",
                      mimeType: "text/plain",
                      sizeBytes: 9,
                      source: { kind: "uploaded", attachmentId: restartPendingId },
                    },
                  ],
                },
              });
              const claimedAtt = userSaved.draft.attachments?.[0];
              if (claimedAtt === undefined || claimedAtt.source.kind !== "uploaded") {
                assert.fail("expected claimed upload");
              }
              const claimedPath = resolveAttachmentPathById({
                attachmentsDir: linkAttachmentsDir,
                attachmentId: claimedAtt.source.attachmentId,
              })!;
              assert.isTrue(yield* fs.exists(claimedPath));

              // Agent reads rev 2 and removes attachment A (rev 3).
              yield* service.readDraft({
                threadId,
                requestNamespace: "test",
                request: { turnItemId: created.turnItemId },
              });
              yield* service.editDraft({
                threadId,
                requestNamespace: "test",
                request: {
                  turnItemId: created.turnItemId,
                  expectedRevision: 2,
                  removeAttachmentIds: ["att-keep"],
                },
              });

              // Simulate server restart: fresh EmailRequests service has no in-memory state.
              yield* withRestartedService((restarted) =>
                Effect.gen(function* () {
                  // "Keep mine": user restores attachment A on top of rev 3 -> must succeed!
                  const kept = yield* restarted.updateDraft({
                    threadId,
                    turnItemId: created.turnItemId,
                    baseRevision: 3,
                    draft: {
                      ...userSaved.draft,
                      body: "Kept after restart",
                    },
                  });
                  assert.equal(kept.draft.attachments?.length, 1);

                  // Remove attachment A again and discard after another restart -> blob reclaimed!
                  yield* restarted.updateDraft({
                    threadId,
                    turnItemId: created.turnItemId,
                    baseRevision: kept.revision,
                    draft: {
                      account: "school",
                      to: ["alice@example.com"],
                      cc: [],
                      bcc: [],
                      subject: "Restart ownership",
                      body: "Dropped",
                    },
                  });
                }),
              );

              yield* withRestartedService((restartedAgain) =>
                restartedAgain.answer({
                  threadId,
                  turnItemId: created.turnItemId,
                  baseRevision: 5,
                  answer: { type: "discard" },
                }),
              );
              assert.isFalse(yield* fs.exists(claimedPath));
            }),
          {
            workspaceRoot,
            baseDir: linkBaseDir,
            attachmentsDir: linkAttachmentsDir,
          },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);
