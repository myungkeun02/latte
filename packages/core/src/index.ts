/**
 * @ax-devstudio/core — Open-source multi-AI coding orchestration engine.
 */

// Core types & model catalog
export * from './dev-studio/types.js';
export {
  MODEL_CATALOG_TTL_MS,
  MODEL_CATALOG_NEGATIVE_TTL_MS,
  DEFAULT_MODEL_PROBE_TIMEOUT_MS,
  formatModelDisplayName,
  parseAgyModelsOutput,
  parseOpenCodeModelsOutput,
  isCommandAvailable,
  getLiveModelCatalog,
  resetLiveModelCatalog,
  refreshLiveModelCatalog,
  type LiveModelSourceStatus,
  type LiveModelCatalogSnapshot,
  type ModelProbeExecFile,
  type RefreshLiveModelCatalogOpts,
} from './dev-studio/model-catalog.js';
export * from './dev-studio/external-hooks.js';

// Core services, hub, remote & devnode server
export {
  DEV_ACTIONS,
  COLLAB_INTERNAL_ACTIONS,
  PROJECT_INTERNAL_ACTIONS,
  LocalDevService,
  appError,
  queuedItemModels,
  type DevBackend,
  type DevHealthDetail,
} from './dev-studio/service.js';
export {
  HostMetricsReader,
  parseVmStatAvailableMb,
  type HostMetrics,
  type HostMetricsDeps,
} from './dev-studio/internal/host-metrics.js';
export {
  DevHub,
  HOST_ID_RE,
  COLLAB_CARD_RE,
  collabApprovalEvent,
  type HubNode,
  type ListQuery,
} from './dev-studio/hub.js';
export {
  DEVNODE_PORT,
  isLoopbackOrTailnet,
  nodeTokenFile,
  createNodeToken,
  readNodeTokenHash,
  extractBearerToken,
  bearerMatchesHash,
  createDevNodeHandler,
  startDevNodeServer,
  startDevNodeServer as createDevNodeServer,
  type DevNodeServerOptions,
} from './dev-studio/node-server.js';

// Stores & queues
export {
  recommendOrchestrationRoles,
  recommendOrchestrationTeam,
  crossFamilyReviewerFor,
  defaultCoordinatorBlock,
  type RecommendOrchestrationRolesOpts,
} from './dev-studio/harness.js';

export * from './dev-studio/blind-review.js';
export * from './dev-studio/lander.js';
export * from './dev-studio/skill-eval.js';
export * from './dev-studio/skill-eval-stats.js';
export * from './dev-studio/skill-eval-fixtures.js';
export * from './dev-studio/skill-eval-bench.js';
export { inferWorkerRole } from './dev-studio/subsessions.js';
export {
  FanoutDesk, buildBlindFanoutPacket,
  type BlindFanoutPacket, type BlindFanoutComparison,
  type FanoutCreateInput, type FanoutHunkPatch, type FanoutPickInput, type FanoutPickResult,
} from './dev-studio/fanout.js';

// Repo harness: `.latte/` principles, result contracts, gates
export {
  LATTE_DIR,
  LATTE_PRINCIPLE_SPECS,
  LATTE_PRINCIPLES_TOTAL_MAX_BYTES,
  LATTE_TRUNCATION_MARKER,
  loadLattePrinciples,
  formatLattePrinciplesBlock,
  type LattePrincipleSpec,
  type LattePrincipleFile,
  type LoadedLattePrinciples,
} from './dev-studio/latte-principles.js';
export { initLatteWorkspace, type LatteInitOptions, type LatteInitResult } from './dev-studio/latte-init.js';
export {
  WORKER_RESULT_CONTRACT,
  REVIEWER_CONTRACT,
  SCOPED_REREVIEW_CONTRACT,
  FORMALIZER_CONTRACT,
  PERF_DEMON_CONTRACT,
  EVIDENCE_FOLLOW_UP,
  STALE_EVIDENCE_FOLLOW_UP,
  STALE_EVIDENCE_REASON,
  EMPTY_PATCH_FOLLOW_UP,
  PREMISE_CHECK_DIRECTIVE,
  TASK_KINDS,
  MUTATING_TOOL_RE,
  normalizeTaskKind,
  kindDirective,
  isReadOnlyRole,
  parseWorkerResult,
  parseReviewResult,
  extractOutOfScopeNotes,
  evidenceCommands,
  splitShellSegments,
  isMutatingTool,
  lastMutatingToolIndex,
  assessEvidence,
  assessEvidenceDetail,
  assessCompletionPatch,
  failureFingerprint,
  type WorkerResultRole,
  type TaskKind,
  type WorkerVerdict,
  type ReviewerVerdict,
  type SpecVerdict,
  type QualityVerdict,
  type EffectiveReviewVerdict,
  type EvidenceAssessment,
  type EvidenceDetail,
  type ParsedWorkerResult,
  type ParsedReviewResult,
  type CompletionPatchInput,
  type CompletionPatchAssessment,
} from './dev-studio/worker-result.js';
export {
  detectDiffSecrets,
  classifyProtectedPaths,
  isUiChangeSet,
  evaluatePrePrGates,
  type SecretKind,
  type SecretFinding,
  type PrePrSensitivity,
  type PrePrBlocker,
  type PrePrGateRequest,
  type PrePrGateResult,
} from './dev-studio/pre-pr-gates.js';
export {
  LATTE_GATES_FILE,
  DEFAULT_LATTE_GATES_CONFIG,
  MAX_SOURCE_BYTES,
  loadLatteGatesConfig,
  isCheckedSource,
  readSourceFiles,
  readSourceFilesWithCoverage,
  checkCodeInvariants,
  runShiftLeftGates,
  verifyBugfixBaselineFailure,
  type CodeRuleId,
  type GateSeverity,
  type GateFinding,
  type WaivedFinding,
  type CodeInvariantResult,
  type LatteGatesConfig,
  type LoadedLatteGates,
  type ShiftLeftGateOptions,
  type ShiftLeftScanCoverage,
  type ReadSourceFilesResult,
  type ShiftLeftReport,
  type BugfixBaselineOptions,
  type BugfixBaselineResult,
} from './dev-studio/shift-left-gates.js';
export {
  isValidSimulatorTarget,
  validateSimulatorUrl,
  isValidBundleId,
  parsePngDimensions,
  parseSimctlDevices,
  selectBestIphoneSimulator,
  listSimulators,
  bootSimulator,
  captureSimulatorScreenshot,
  openSimulatorUrl,
  launchSimulatorApp,
  type SimulatorExec,
  type SimulatorExecOpts,
  type SimulatorDevice,
  type SimulatorListResult,
  type SimulatorBootResult,
  type SimulatorScreenshotResult,
  type SimulatorActionResult,
} from './dev-studio/simulator.js';
export {
  DEFAULT_IMAGE_MODEL,
  DEFAULT_AGY_IMAGE_DRIVER_MODEL,
  FALLBACK_IMAGE_MODELS,
  VALID_ASPECT_RATIOS,
  VALID_IMAGE_EXTENSIONS,
  detectAgyImageBin,
  resolveConfinedImagePath,
  resolveImageApiKey,
  buildModelChain,
  generateNanoBananaImage,
  type ImageGenEngine,
  type ImageGenExec,
  type ImageGenInput,
  type ImageGenOptions,
  type ImageGenResult,
} from './dev-studio/image-gen.js';
export {
  validateBrowserQaUrl,
  validateCssSelector,
  detectBrowserEngines,
  extractHtmlTitle,
  checkDomSelector,
  runBrowserQa,
  type BrowserQaExec,
  type BrowserQaStatus,
  type DetectBrowserEnginesOpts,
  type BrowserQaInput,
  type BrowserQaResult,
  type BrowserQaExecOpts,
} from './dev-studio/browser-qa.js';
export {
  DevProjectStore,
  PROJECT_ID_RE,
  COORDINATOR_VENDORS,
  DEFAULT_PROJECT_ROLES,
  seedDevProjects,
  deriveProjectId,
  firstLineOf,
  defaultProjectSessionTitle,
  resolveProjectRepo,
  normalizeProjectInput,
  parseDevProjectsJson,
  allowedDevProjectModels,
  isValidMainSessionId,
  isCoordinatorCapableModel,
  isCoordinatorCapableSessionModel,
  isProjectMainSession,
  type DevProjectOrchestrationMode,
  type DevProjectRoles,
  type DevStudioProject,
  type DevProjectRecord,
} from './dev-studio/dev-projects.js';
export {
  AttentionStore,
  ATTENTION_KINDS,
  COLLAB_BLOCKED_TTL_MS,
  collectAttentionItems,
  buildAttentionQueue,
  parseAttentionTarget,
  type AttentionKind,
  type AttentionItem,
  type AttentionCounts,
  type AttentionSnapshot,
} from './dev-studio/attention.js';
export {
  DevUsageLedger,
  attributeDevUsageEvents,
  buildDevUsageEvent,
  type DevUsageEvent,
  type DevUsageBatch,
} from './dev-studio/usage-rollup.js';

// Scanner, parsers, stream, runner, preview, PRs, issues, attachments
export {
  BLOCKED_PATH_FRAGMENTS,
  hasBlockedPathFragment,
  studioSessionsDir,
  isAllowedRepoPath,
  gitCmd,
  gitSnapshot,
  loadSessionDetail,
  HEADLESS_PROMPT_PREFIXES,
  isHeadlessSummary,
  isScratchDir,
  isTempDir,
} from './dev-studio/scanner.js';
export {
  emptyState,
  feedLines,
  titleOf,
  TurnBuilder,
  normalizeTool,
  lineDiff,
  patchDiff,
  type ScanState,
  type TranscriptKind,
} from './dev-studio/parsers.js';
export {
  StreamParser,
  parseClaudeRateLimitEvent,
  type RunEvent,
} from './dev-studio/stream-parse.js';
export { DevBus, type SeqEvent } from './dev-studio/bus.js';
export { DevRunner, parseMentions } from './dev-studio/runner.js';
export {
  AttachStore,
  MAX_ATTACH_BYTES,
  ATTACH_ID_RE,
  attachAllowed,
  type AttachMeta,
} from './dev-studio/attach.js';
export {
  PreviewService,
  UDID_RE,
  OWN_PORTS,
  runtimeLabel,
  parseSimctlBooted,
  parseLsofListeners,
  parseLsofCwds,
  parseLsofPorts,
  validProxyPort,
  proxyLocal,
  rewriteHtml,
  proxyWeb,
  type LsofListener,
  type ProxyRequest,
  type ProxyResponse,
} from './dev-studio/preview.js';
export {
  PrCache,
  GH_PR_FIELDS,
  defaultGhRunner,
  checkState,
  parseGhPrs,
  prLink,
  parseGithubPrRef,
  prNumberFromUrl,
  samePr,
  isPrClosedFor,
  type GhExecOptions,
  type GhRunner,
  type GithubPrRef,
  type PrCacheCredentialHint,
} from './dev-studio/prs.js';
export {
  IssueCache,
  GH_ISSUE_FIELDS,
  issueBranchName,
  parseGhIssues,
  parseLinearIssues,
  fenceIssueText,
  buildIssueSeedPrompt,
  linkIssuesToSessions,
  type IssueCacheOptions,
} from './dev-studio/issues.js';
export {
  DEFAULT_GH_ACCOUNT,
  resolveGhAccount,
  accountQualifiedKey,
  defaultGhBinary,
  defaultGhTokenForAccount,
  ghChildEnv,
  resolveGhEnv,
  GhCredentialStore,
  type GhCredential,
  type GhCredentialContext,
  type GhCredentialProjectLike,
  type GhCredentialSessionLike,
  type GhCredentialResolverOptions,
} from './dev-studio/gh-credentials.js';

// Orchestration, collaboration, auto-archive, CI wake, CLI attach, SSH keys, usage limits
export { parseTestCommand, type PendingApproval } from './dev-studio/collab.js';
export {
  resolveAutoArchiveSettings,
  cleanupChildrenForCoordinator,
  type AutoArchiveSettings,
  type AutoArchiveState,
  type CleanupChildrenResult,
} from './dev-studio/auto-archive.js';
export {
  CiWakeWatcher,
  parseGithubRepoSlug,
  parsePrInput,
  type CiWakeSessionPayload,
  type PrCiFetchResult,
} from './dev-studio/ci-wake.js';
export { formatUsageLimitNotice } from './dev-studio/usage-limit.js';
export {
  devRateLimitKey,
  isOpenCodeStatsReading,
} from './dev-studio/opencode-usage.js';
export {
  shellQuote,
  safeVendor,
  safeCliSessionId,
  safeSshTarget,
  vendorForSession,
  localSessionIdOf,
  externalCliIdForVendor,
  buildInteractiveCliCommand,
  buildAttachInfo,
  buildShellAttachCommand,
  buildSshAttachArgs,
  type AttachCommandSpec,
  type BuildAttachInput,
} from './dev-studio/cli-attach.js';
export {
  SshAuthorizedKeysStore,
  SSH_KEY_COMMENT_RE,
  SSH_FINGERPRINT_RE,
  validateSshKeyComment,
  commentFromDeviceName,
  sshKeyFingerprint,
  parseSshEd25519PublicKey,
  type ParsedSshEd25519Key,
  type ManagedSshKey,
  type SshKeyAddResult,
  type SshKeyRemoveResult,
} from './dev-studio/ssh-keys.js';
export {
  HubApiUnreachableError,
  isHubUnreachableError,
  type DevApiCaller,
  type DevApiChatMessage,
  type DevApiChatRequest,
  type DevApiReviewRequest,
} from './dev-studio/hub-api-proxy.js';
export {
  WORKTREE_CONFIG_FILE,
  worktreeConfigHash,
  isWorktreeConfigTrusted,
  trustWorktreeConfig,
  safeRelativePath,
  parseSafeSetupCommand,
  loadWorktreeSetupConfig,
  applyWorktreeSetup,
  type WorktreeSetupConfig,
  type WorktreeSetupResult,
  type SetupCommandRunner,
} from './dev-studio/worktree-setup.js';

// Agents & policy
export {
  ACP_CLI_REGISTRY,
  ACP_VENDORS,
  isAcpVendor,
  acpSpecFor,
  resolveAcpEnv,
  resolveAcpBin,
  isAcpInstalled,
  installedOptionalAcpVendors,
  type AcpCliSpec,
} from './dev-studio/agents/acp-registry.js';
export {
  MAX_LINE,
  AcpFrameTooLargeError,
  RpcError,
  RpcPeer,
  spawnWire,
  killProcessGroup,
  classifyOversizedPrefix,
  createJsonLineDecoder,
  type Wire,
  type WireFactory,
  type OversizedLineInfo,
  type OversizedFrameClassification,
} from './dev-studio/agents/wire.js';
export {
  AcpConnection,
  AcpTurnMapper,
  ProvisionalFailureBuffer,
  STEER_PROMPT_REQUIRED_GRACE_MS,
  extractAcpUsage,
  isTransientFailureNotice,
  acpCommand,
  acpCwd,
  acpMcpServer,
} from './dev-studio/agents/acp.js';
export type {
  SteerResult,
  AgentConnection,
  AgentSpec,
  AgentTurnInput,
  AgentTurnResult,
  AgentEvent,
  PermissionAsk,
  PermissionDecision,
} from './dev-studio/agents/types.js';
export {
  OrchestrationDesk,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_MAX_ATTEMPTS,
  MAX_TASKS_PER_RUN,
  DISPATCH_STALE_THRESHOLD,
  OPEN_PR_GUARD,
  REVIEW_ROUND_CAP,
  reviewRoundCap,
  dependencyContext,
  workerPreamble,
  validateTaskDag,
  reconcileDag,
  checkStaleBase,
  summaryOfRun,
  formatAggregationReport,
  formatOwnerRunSummary,
  type OrchestrationTaskStatus,
  type OrchestrationRunStatus,
  type DagConvergence,
  type OrchestrationDecisionGate,
  type StaleBaseCheckResult,
  type GitBehindRunner,
  type OrchestrationTask,
  type OrchestrationRun,
  type TaskSpecInput,
  type ChildTurnOutcome,
} from './dev-studio/orchestration.js';
export {
  MIN_CLI_VERSION,
  VERSION_PROBE_TIMEOUT_MS,
  VERSION_PROBE_MAX_BYTES,
  VERSION_CACHE_TTL_MS,
  parseSemver,
  compareSemver,
  probeCliVersion,
  checkLaunchPreflight,
  resetLaunchPreflightCache,
  type LaunchPreflightStatus,
  type LaunchPreflightResult,
  type VersionProbeOutput,
  type VersionProbeRunner,
  type LaunchPreflightOpts,
} from './dev-studio/launch-preflight.js';
export {
  ALL_TRUST_VENDORS,
  TrustOwnershipLedger,
  wouldTrustAHome,
  preseedWorkspaceTrust,
  revokeOwnedWorkspaceTrust,
  type TrustVendor,
  type TrustLedgerEntry,
  type PreseedWorkspaceTrustOpts,
  type PreseedTrustResult,
  type RevokeWorkspaceTrustOpts,
  type RevokeTrustResult,
} from './dev-studio/workspace-trust.js';
export {
  SessionSearchIndex,
  identifierShadowTerms,
  isLiteralSearchPattern,
  planSearchQueries,
  buildSessionHandoffSnapshot,
  type SearchStrategy,
  type HandoffMode,
  type IndexedTurnInput,
  type SessionMetaInput,
  type SessionSearchHit,
  type SessionSearchResult,
  type IndexFileResult,
  type SessionHandoffTurn,
  type SessionHandoffInput,
  type SessionHandoffSnapshot,
} from './dev-studio/session-search.js';
export { AgentPool } from './dev-studio/agents/pool.js';
export {
  SubsessionBroker,
  SIMULATOR_TOOLS,
  BROWSER_QA_TOOL,
  AX_TOOLS,
  type SubsessionImageBlock,
  type SubsessionToolResult,
} from './dev-studio/agents/subsession-broker.js';
export {
  autoVerdict,
  commandReason,
  confinedReason,
  confinedReasonDetail,
  isSecretPath,
  insideWorkspace,
  readOnlyToolName,
  readOnlyCommand,
  readOnlyPython,
  type ApprovalMode,
  type PolicyContext,
  type AutoVerdict,
} from './dev-studio/agents/policy.js';
export { resolveClaudeBin, resolveCodexBin } from './dev-studio/invocation.js';

// Lib & LLM helpers
export { defaultExec, type Exec, type ExecOptions, type ExecResult } from './lib/exec.js';
export { maskSecrets, maskSensitiveText } from './lib/mask.js';
export { escapeTaskData, maskPii, stripNul, clipBytes, senderAddress } from './lib/sanitize.js';
export { redactSecrets, redactDeep, maskParams, containsSecretShape, isSecretKey, PAGE_OUTPUT, type RedactOptions } from './lib/redact.js';
export { ruleHits, REMOVED, type Hit, type ExtractionHints } from './lib/injection.js';
export {
  KRW_PER_USD,
  CACHE_READ_MULTIPLIER,
  CACHE_WRITE_MULTIPLIER,
  pricePerMTok,
  isUncachedInputVendor,
  estimateUsd,
  usdToKrw,
  estimateKrw,
  callEstimateKrw,
} from './llm/price.js';
export { llmErrorKind, type LlmErrorKind } from './llm/error-kind.js';
export {
  ACCOUNTS,
  MODEL_ACCOUNTS,
  CLAUDE_ACCOUNT_IDS,
  defaultAccountForVendor,
  claudeConfigDir,
  claudeConfigDirDisplay,
  codexSessionsDir,
  type Account,
  type AccountId,
  type AccountVendor,
} from './llm/accounts.js';
export {
  codexHomeDir,
  codexSessionsDirOf,
  codexCandidateBins,
  isCodexBinInstalled,
  hasCodexAuthFile,
  hasCodexLogin,
  resolveCodexEnabled,
  type CodexDetectIo,
} from './llm/codex-auth.js';
export { fetchCodexQuota, resetCodexQuotaState, CODEX_QUOTA_TIMEOUT_MS, type CodexQuotaFetchResult } from './llm/codex-usage.js';
export { resolveAgyBin } from './llm/agy.js';
export {
  fetchAgyQuota,
  resetAgyQuotaState,
  devRateLimitFromAgyReading,
  deriveEstimatedAgyWindows,
  hasAgyCredentials,
  parseAgyUsageStdout,
  type AgyQuotaFetchResult,
  type AgyUsageReading,
  type AgyUsageBucket,
  type AgyUsageWindow,
} from './llm/agy-usage.js';
export {
  API_VENDORS,
  DEEPSEEK_SECRET,
  KIMI_SECRET,
  DEEPSEEK_BASE_URL,
  KIMI_BASE_URL,
  isApiVendor,
  apiVendorSecret,
  clearProviderKeyCache,
  createProviderKeyResolver,
  resolveApiBaseUrl,
  validateHttpsBaseUrl,
  extractOpenAiUsage,
  runOpenAiCompat,
  type ApiVendorMeta,
  type OpenAiUsageRaw,
  type ExtractedApiUsage,
  type OpenAiCompatDeps,
} from './llm/openai-compat.js';
export { extractStructuredJson } from './llm/gemini.js';
export type { ApiVendor, Company, Tier, Sampling, ModelSpec, LlmRequest, AdapterOutput, LlmResult } from './llm/types.js';
