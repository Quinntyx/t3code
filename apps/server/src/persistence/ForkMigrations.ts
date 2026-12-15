import VoiceNotificationIndex from "./ForkMigrations/10000_VoiceNotificationIndex.ts";
import SubagentLineageIndex from "./ForkMigrations/10001_SubagentLineageIndex.ts";
import OverloadedFailureIndex from "./ForkMigrations/10002_OverloadedFailureIndex.ts";
import WaitingEmailRequestIndex from "./ForkMigrations/10003_WaitingEmailRequestIndex.ts";
import ScratchDocuments from "./ForkMigrations/10004_ScratchDocuments.ts";
import CohortPendingRecoveryIndex from "./ForkMigrations/10005_CohortPendingRecoveryIndex.ts";
import AwaitedEventListenersIndex from "./ForkMigrations/10006_AwaitedEventListenersIndex.ts";
import ProxyUsageRequests from "./ForkMigrations/10007_ProxyUsageRequests.ts";
import ThreadSnoozeTimers from "./ForkMigrations/10008_ThreadSnoozeTimers.ts";
import LocalThreadWatches from "./ForkMigrations/10009_LocalThreadWatches.ts";

// Effect skips everything below a table's highest id. Keep fork ids out of the upstream ledger.
export const FORK_MIGRATION_TABLE = "fork_sql_migrations";

export const forkMigrationEntries = [
  [10000, "VoiceNotificationIndex", VoiceNotificationIndex],
  [10001, "SubagentLineageIndex", SubagentLineageIndex],
  [10002, "OverloadedFailureIndex", OverloadedFailureIndex],
  [10003, "WaitingEmailRequestIndex", WaitingEmailRequestIndex],
  [10004, "ScratchDocuments", ScratchDocuments],
  [10005, "CohortPendingRecoveryIndex", CohortPendingRecoveryIndex],
  [10006, "AwaitedEventListenersIndex", AwaitedEventListenersIndex],
  [10007, "ProxyUsageRequests", ProxyUsageRequests],
  [10008, "ThreadSnoozeTimers", ThreadSnoozeTimers],
  [10009, "LocalThreadWatches", LocalThreadWatches],
] as const;

export const forkMigrationManifest = forkMigrationEntries.map(([id, name]) => [id, name] as const);
