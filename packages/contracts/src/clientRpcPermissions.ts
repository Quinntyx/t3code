import * as Schema from "effect/Schema";
import { PullRequestActionInput } from "./pullRequest.ts";
import {
  actionOpensPullRequest,
  GitPreparePullRequestThreadInput,
  GitRunStackedActionInput,
} from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [ORCHESTRATION_V2_WS_METHODS.exportMachineHandoff]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.importMachineHandoff]: AuthOrchestrationOperateScope,
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.serverMcpServerSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.serverMcpServerSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.serverMcpServerSignOut]: AuthProvidersManageScope,
  [WS_METHODS.serverInstallMcpServer]: AuthSettingsWriteScope,
  [WS_METHODS.serverUpdateMcpServer]: AuthSettingsWriteScope,
  [WS_METHODS.serverRemoveMcpServer]: AuthSettingsWriteScope,
  [WS_METHODS.serverRestartMcpServer]: AuthSettingsWriteScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The agent's commands can read the stored key, as they can read what a sent message names.
  [WS_METHODS.secretsStorePasted]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsMergeStack]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsMoveThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  // Rebases and force-pushes branches, and can message the threads' agents.
  [WS_METHODS.gitRestackThreads]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsCategoriesUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsCategoriesDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsRoomsUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsRoomsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsSendMessage]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsMarkRead]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsResetContext]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsCancelContextReset]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsReorderSidebar]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsUpdateMemory]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsReflectNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsAssignThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsExtendThreadLifetime]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsPushEvent]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsSourcesUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsSourcesSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsSourcesDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsSourcesRotateWebhookToken]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsSourcesTriggerNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsListenersUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsListenersSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsListenersDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsEmit]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsEdit]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsAttachHeartbeatPreset]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsAttachDreamingPreset]: AuthOrchestrationOperateScope,
  [WS_METHODS.eventsCreateBotSchedule]: AuthOrchestrationOperateScope,
  [WS_METHODS.peerThreadsWarm]: AuthOrchestrationOperateScope,
  [WS_METHODS.peerThreadsSeed]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  [WS_METHODS.emailAnswerRequest]: AuthOrchestrationOperateScope,
  [WS_METHODS.emailUpdateDraft]: AuthOrchestrationOperateScope,
  [WS_METHODS.emailSearchInbox]: AuthOrchestrationOperateScope,
  [WS_METHODS.emailResolveReply]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.scratchSave]: AuthOrchestrationOperateScope,
  [WS_METHODS.scratchSetCursor]: AuthOrchestrationOperateScope,
  [WS_METHODS.scratchConsumeChunk]: AuthOrchestrationOperateScope,
  [WS_METHODS.scratchCreateImageUploadUrl]: AuthOrchestrationOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.discoverStatus]: AuthAccessWriteScope,
  [WS_METHODS.discoverConfigure]: AuthAccessWriteScope,
  [WS_METHODS.discoverRevoke]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Send stores and sends a report from a thread's turn: the bar of running that thread.
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodePullRequestAction = Schema.decodeUnknownSync(PullRequestActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.discoverConfigure) return AuthStandardClientScopes;
  if (
    method === ORCHESTRATION_V2_WS_METHODS.exportMachineHandoff ||
    method === ORCHESTRATION_V2_WS_METHODS.importMachineHandoff
  ) {
    return [AuthOrchestrationOperateScope, AuthSourceControlWriteScope];
  }
  // Restacking can hand a conflicted rebase to the stacked thread's agent.
  if (
    method === WS_METHODS.pullRequestsRunAction &&
    input !== undefined &&
    decodePullRequestAction(input).restackDependents === true
  ) {
    return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRestackThreads) {
    return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (payload.threadId !== undefined && actionOpensPullRequest(payload.action))
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
