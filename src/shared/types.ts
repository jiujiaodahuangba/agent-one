// ============================================================================
// Agenti — Shared Core Types (Zero Electron Dependencies)
// ============================================================================

export type SourceKind = 'zentao' | 'github' | 'gitlab' | 'custom-rest' | 'webhook';

export type AgentKind = 'codex' | 't3' | 'antigravity' | 'codebuddy' | 'claude' | 'custom';

export type DispatchMode = 'worktree-fix' | 'current-branch-fix' | 'analyze-only';

export type ThemeMode = 'system' | 'light' | 'dark';

export type ResolvedTheme = 'light' | 'dark';

export type ServiceStack = 'maven' | 'frontend' | 'node' | 'custom';

export type DeployTargetKind =
  | 'docker-start-sh'
  | 'ssh-static-web'
  | 'node-runtime'
  | 'custom-script';

export type AutonomyLevel =
  | 'analyze-only'
  | 'approve-before-push'
  | 'approve-before-release'
  | 'full-auto';

export type TaskPhase =
  | 'queued'
  | 'investigating'
  | 'waiting_approval'
  | 'deploying'
  | 'verifying'
  | 'closing'
  | 'completed'
  | 'failed'
  | 'stopped';

export type TaskStatus = 'queued' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'stopped';

// ============================================================================
// Server, Build, Deploy & ServiceAsset
// ============================================================================

export interface ServerConnectionConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: 'privateKey' | 'password';
  password?: string;
  privateKeyPath?: string;
  privateKeyPassphrase?: string;
  timeoutSec: number;
  remoteTempDir: string;
  notes?: string;
}

export interface BuildSpec {
  stack: ServiceStack;
  /** Local git/code repository root directory */
  repoPath: string;
  /** Optional sub-module relative path (Maven -pl or monorepo package dir) */
  subModule?: string;
  maven?: {
    mvnPath?: string;
    javaHome?: string;
    settingsXml?: string;
    profiles?: string;
    args?: string;
    installLocallyWhenDep?: boolean;
  };
  node?: {
    packageManager?: 'auto' | 'pnpm' | 'npm' | 'yarn';
    nodePath?: string;
    installCommand?: string;
    buildCommand?: string;
    outputDir?: string;
  };
  custom?: {
    buildCommand: string;
    artifactPath: string;
  };
}

export interface DeployTargetSpec {
  kind: DeployTargetKind;
  serverId: string;
  enableBackup: boolean;
  keepBackups: number;
  verifyMd5: boolean;
  dockerStartSh?: {
    containerName: string;
    startShPath: string;
    baseDir: string;
    jarDir: string;
    logDir: string;
    serviceName: string;
    jarName: string;
    port: number;
    preCheck: boolean;
    startupKeyword: string;
    startupTimeoutSec: number;
  };
  sshStaticWeb?: {
    remoteDeployDir: string;
    backupBaseDir: string;
    useSymlinkSwitch?: boolean;
    reloadCommand?: string;
    healthCheckUrl?: string;
    startupTimeoutSec?: number;
  };
  nodeRuntime?: {
    runtime: 'docker' | 'pm2' | 'systemd';
    remoteAppDir: string;
    backupBaseDir?: string;
    serviceOrContainerName: string;
    installProdDeps?: boolean;
    restartCommand: string;
    port?: number;
    healthCheckUrl?: string;
    logCommand?: string;
    startupTimeoutSec?: number;
  };
  customScript?: {
    remoteTempDir: string;
    target: 'host' | 'container';
    containerName?: string;
    scriptContent: string;
    healthCheckCommand?: string;
    logCommand?: string;
  };
}

export interface ServiceAsset {
  id: string;
  name: string;
  displayName?: string;
  enabled: boolean;
  stack: ServiceStack;
  /** Pure library / SDK module that only builds/installs locally without deploying */
  libraryOnly?: boolean;
  build: BuildSpec;
  deploy?: DeployTargetSpec;
  envProfileIds?: string[];
  manualDependsOn?: string[];
  matchKeywords?: string[];
}

export interface StartShServiceItem {
  name: string;
  jar: string;
  port: number;
  env: string;
  mode: string;
  args: string;
  localProjectDir?: string;
  localModule?: string;
}

export interface BuildArtifact {
  serviceId: string;
  serviceName: string;
  stack: ServiceStack;
  kind: 'file' | 'directory' | 'archive';
  localPath: string;
  fileName: string;
  sizeBytes: number;
  md5?: string;
  gitCommit?: string;
  gitBranch?: string;
  /** Temporary archive created by builder that caller may clean up after deploy */
  temporary?: boolean;
}

export interface ServiceInspectResult {
  serviceId: string;
  serviceName: string;
  stack: ServiceStack;
  repoExists: boolean;
  isGitRepo: boolean;
  currentBranch?: string;
  branches: string[];
  isDirty: boolean;
  dirtyFiles: string[];
  lastCommit?: string;
  detectedPackageManager?: string;
  detectedModules?: string[];
  latestArtifact?: {
    path: string;
    name: string;
    sizeBytes: number;
    mtimeMs: number;
  };
  warnings: string[];
}

export type DeployStepId =
  | 'prepare'
  | 'build'
  | 'upload'
  | 'backup_switch'
  | 'restart'
  | 'health_check';

export type DeployStepStatus = 'pending' | 'running' | 'success' | 'failed' | 'skipped';

export interface PipelineStepState {
  id: DeployStepId;
  label: string;
  status: DeployStepStatus;
  message?: string;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
}

export interface UploadProgress {
  transferredBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  fileName: string;
}

export interface DeployPlan {
  serviceId: string;
  serviceName: string;
  stack: ServiceStack;
  targetKind: DeployTargetKind | 'library-only';
  serverLabel: string;
  steps: string[];
  warnings: string[];
  ready: boolean;
}

export interface BackupEntry {
  name: string;
  fullPath: string;
  archiveDir?: string;
  sizeBytes: number;
  modifiedAt: string;
  source: 'start_sh' | 'static_release' | 'node_backup' | 'host';
}

export interface ServiceRuntimeStatus {
  serviceId: string;
  serviceName: string;
  stack: ServiceStack;
  status: 'running' | 'stopped' | 'degraded' | 'unknown';
  pid?: string;
  port?: number;
  summary: string;
  rawOutput?: string;
  checkedAt: string;
}

export interface DeployLogEntry {
  id: number;
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'success' | 'cmd';
  step?: DeployStepId;
  text: string;
}

export interface DeployResult {
  ok: boolean;
  serviceId: string;
  serviceName: string;
  action: 'deploy' | 'rollback';
  summary: string;
  warning?: string;
  failedStep?: DeployStepId;
  backupName?: string;
  artifactPath?: string;
  pid?: string;
  port?: number;
  steps: PipelineStepState[];
  tailLog?: string;
}

// ============================================================================
// Dependency Graph & Impact Analysis
// ============================================================================

export type RiskSignal =
  | 'sql_or_ddl_changed'
  | 'config_or_env_changed'
  | 'multi_service_impact'
  | 'shared_library_changed'
  | 'dirty_unrelated_files'
  | 'unmerged_worktree_branch'
  | 'dependency_cycle'
  | 'unresolved_deploy_failure'
  | 'undeployed_code_changes';

export interface DependencyEdge {
  fromServiceId: string;
  toServiceId: string;
  reason: 'maven-pom' | 'package-json' | 'manual';
  detail?: string;
}

export interface ImpactServiceEntry {
  serviceId: string;
  serviceName: string;
  stack: ServiceStack;
  repoPath: string;
  directChangedFiles: string[];
  reason: 'direct-change' | 'transitive-dependency';
  needsBuild: boolean;
  needsDeploy: boolean;
  note?: string;
}

export interface ReleasePlanStep {
  order: number;
  serviceId: string;
  serviceName: string;
  stack: ServiceStack;
  action: 'local-install' | 'build-and-deploy' | 'skip-docs-only';
  dependsOn: string[];
  reason: string;
}

export interface ImpactAnalysisResult {
  analyzedAt: string;
  impactedServices: ImpactServiceEntry[];
  releasePlan: ReleasePlanStep[];
  dependencyGraph: DependencyEdge[];
  riskSignals: RiskSignal[];
  hasCycle: boolean;
  cycleNodes?: string[];
  summary: string;
}

// ============================================================================
// Delivery Policy, Safety Gates & Approvals
// ============================================================================

export interface SafetyGates {
  requireApprovalOnSqlOrConfig: boolean;
  multiServiceMode: 'auto-topo-order' | 'require-approval';
  allowAutoAssignByRole: boolean;
  allowAutoResolve: boolean;
  /** Require at least one successful deployment when deployable service code changed before full-auto resolve */
  requireDeployBeforeAutoResolve?: boolean;
  onDeployFailure: 'return-logs-to-agent' | 'auto-rollback' | 'pause-for-human';
  maxDeployRetriesPerTask: number;
  blockUnmergedWorktreeDeploy: boolean;
}

export interface RoutePolicyRule {
  id: string;
  name: string;
  enabled: boolean;
  sourceId: string;
  keywords: string;
  primaryServiceId: string;
  relatedServiceIds: string[];
  /** Fallback raw repo path when not bound to a ServiceAsset yet */
  repoPath?: string;
  extraRepoPaths?: string[];
  agentId: string;
  promptTemplateId?: string;
  envProfileId?: string;
  workMode: DispatchMode;
  baseBranch: string;
  autoTriggerOnNewIssue: boolean;
  autonomyLevel: AutonomyLevel;
  gatesOverride?: Partial<SafetyGates>;
  extraPrompt?: string;
}

export type ApprovalKind =
  | 'git-push'
  | 'deploy'
  | 'multi-service-deploy'
  | 'handoff'
  | 'rollback'
  | 'decision';

export interface ApprovalOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface ApprovalPreview {
  services?: string[];
  files?: string[];
  branch?: string;
  proposedAction?: string;
  proposedAssignee?: string;
  proposedComment?: string;
  riskSignals?: RiskSignal[];
  options?: ApprovalOption[];
}

export interface ApprovalRecord {
  id: string;
  taskId: string;
  kind: ApprovalKind;
  title: string;
  reason: string;
  targetDigest: string;
  preview: ApprovalPreview;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  createdAt: string;
  decidedAt?: string;
  expiresAt?: string;
  userNote?: string;
  /** Whether the issued one-time approvalToken has already been consumed */
  consumed?: boolean;
}

export type PolicyDecision = 'allow' | 'deny' | 'require_approval';

export interface PolicyEvaluationResult {
  decision: PolicyDecision;
  reason: string;
  approvalKind?: ApprovalKind;
  riskSignals: RiskSignal[];
}

// ============================================================================
// Issue Sources, Workflows & Environments
// ============================================================================

export type DatabaseKind =
  | 'mysql'
  | 'postgresql'
  | 'sqlite'
  | 'mongodb'
  | 'redis'
  | 'mssql'
  | 'oracle'
  | 'other';

export interface DatabaseConnectionConfig {
  id: string;
  name: string;
  kind: DatabaseKind;
  host?: string;
  port?: string;
  database?: string;
  username?: string;
  password?: string;
  connectionUrl?: string;
  /** Optional SSH server ID (from config.servers) used to tunnel into intranet databases */
  sshServerId?: string;
  readOnly?: boolean;
  notes?: string;
}

export interface ServiceEndpointConfig {
  id: string;
  name: string;
  url: string;
  notes?: string;
}

export interface EnvVarEntry {
  id: string;
  key: string;
  value: string;
  secret?: boolean;
}

export interface ProjectEnvProfile {
  id: string;
  name: string;
  enabled: boolean;
  repoPath: string;
  databases: DatabaseConnectionConfig[];
  services: ServiceEndpointConfig[];
  envVars: EnvVarEntry[];
  commands?: string;
  notes?: string;
}

export interface IssueSourceConfig {
  id: string;
  name: string;
  kind: SourceKind;
  enabled: boolean;
  // Zentao
  baseUrl?: string;
  webBaseUrl?: string;
  account?: string;
  password?: string;
  productId?: number | null;
  onlyAssignedToMe?: boolean;
  onlyActive?: boolean;
  // GitHub
  githubRepo?: string;
  githubToken?: string;
  githubAssignee?: string;
  githubLabels?: string;
  // GitLab
  gitlabUrl?: string;
  gitlabProjectId?: string;
  gitlabToken?: string;
  gitlabAssignee?: string;
  gitlabLabels?: string;
  // Custom REST
  restUrl?: string;
  restHeadersJson?: string;
  restItemsPath?: string;
  restFieldId?: string;
  restFieldTitle?: string;
  restFieldStatus?: string;
  restFieldDescription?: string;
  restFieldUrl?: string;
  restFieldAssignee?: string;
  restFieldPriority?: string;
  // Webhook
  webhookSecret?: string;
  /** Default false in Agenti since agents use local MCP Server rather than raw credentials */
  shareCredentialsWithAgent?: boolean;
}

export interface IssueItem {
  key: string;
  externalId: string;
  sourceId: string;
  sourceName: string;
  sourceKind: SourceKind;
  projectName: string;
  title: string;
  status: string;
  priority: string;
  assignee: string;
  assignedToAccount?: string;
  openedBy?: string;
  openedByAccount?: string;
  productId?: number;
  projectId?: number;
  executionId?: number;
  openedDate: string;
  moduleTitle?: string;
  labels?: string[];
  webUrl: string;
  description?: string;
}

export interface IssueActivity {
  id: string;
  date: string;
  actor: string;
  action: string;
  summary: string;
  comment?: string;
  changes?: string[];
}

export interface IssueAttachment {
  title: string;
  url?: string;
  localPath?: string;
  isImage?: boolean;
  previewDataUrl?: string;
}

export interface IssueDetail extends IssueItem {
  descriptionText: string;
  statusSummary?: string;
  attachments: IssueAttachment[];
  activities?: IssueActivity[];
}

export interface IssueChangeEvent {
  type: 'added' | 'status-changed';
  issue: IssueItem;
  fromStatus?: string;
  toStatus?: string;
}

export type IssueHandoffAction = 'resolve' | 'assign';

export interface IssueUserOption {
  value: string;
  label: string;
  account: string;
  numericId?: number;
  role?: string;
}

export interface IssueBuildOption {
  value: string;
  label: string;
}

export interface RepoGitPreflight {
  isGitRepo: boolean;
  workDir: string;
  branch?: string;
  dirtyCount: number;
  unpushedCount: number;
  hasUpstream: boolean;
  summary: string;
}

export type WorkflowRoleKey =
  | 'product'
  | 'frontend'
  | 'backend'
  | 'qa'
  | 'mobile'
  | 'ops'
  | 'design'
  | 'dev'
  | 'other';

export interface RoleAssigneeEntry {
  id: string;
  roleKey: string;
  roleLabel: string;
  responsibility?: string;
  value: string;
  label: string;
  account: string;
}

export interface IssueWorkflowMeta {
  issueKey: string;
  sourceId: string;
  sourceKind: SourceKind;
  sourceName: string;
  supportsRemoteAssign: boolean;
  supportsRemoteResolve: boolean;
  supportsMailto: boolean;
  supportsResolution: boolean;
  supportsBuild: boolean;
  supportsConsumed: boolean;
  supportsLabels: boolean;
  supportsCloseOnResolve: boolean;
  users: IssueUserOption[];
  builds: IssueBuildOption[];
  resolutions: Array<{ value: string; label: string }>;
  defaultQaAssignee?: string;
  defaultQaLabel?: string;
  defaultResolveAssignee?: string;
  defaultResolveLabel?: string;
  defaultAssignAssignee?: string;
  defaultAssignLabel?: string;
  roleAssignees?: RoleAssigneeEntry[];
  currentAssignee?: string;
  fallbackAssignUrl?: string;
  fallbackResolveUrl?: string;
  gitPreflight?: RepoGitPreflight;
  warning?: string;
}

export interface IssueHandoffRequest {
  issueKey: string;
  taskId?: string;
  action: IssueHandoffAction;
  assignedTo?: string;
  assignedToLabel?: string;
  role?: string;
  mailto?: string[];
  resolution?: string;
  resolvedBuild?: string;
  resolvedDate?: string;
  consumed?: number;
  duplicateBug?: number;
  labels?: string[];
  closeIssue?: boolean;
  comment?: string;
  agentId?: string;
  model?: string;
  reasoningEffort?: AgentConfig['reasoningEffort'];
}

export interface IssueHandoffResult {
  ok: boolean;
  message?: string;
  error?: string;
  taskId?: string;
  fallbackUrl?: string;
  usedWebFormFallback?: boolean;
}

export interface SavedWorkflowContact {
  id: string;
  sourceId?: string;
  value: string;
  label: string;
  account: string;
  role: WorkflowRoleKey;
}

export interface WorkflowPreferences {
  savedContacts: SavedWorkflowContact[];
  recentBySource: Record<string, IssueUserOption[]>;
  lastBuildBySource: Record<string, string>;
  defaultResolveAssigneeBySource: Record<string, IssueUserOption>;
  defaultAssignAssigneeBySource: Record<string, IssueUserOption>;
  roleAssigneesBySource: Record<string, RoleAssigneeEntry[]>;
  lastConsumed?: string;
  preferWebResolveBySource: Record<string, boolean>;
}

export interface ParkedIssueInfo {
  issueKey: string;
  parkedAt: string;
  note?: string;
  resumeAt?: string;
}

// ============================================================================
// Agents, Prompt Templates & Tasks
// ============================================================================

export interface AgentConfig {
  id: string;
  name: string;
  kind: AgentKind;
  enabled: boolean;
  cliPath: string;
  model?: string;
  reasoningEffort?: '' | 'low' | 'medium' | 'high' | 'xhigh';
  extraArgs?: string;
  customCommand?: string;
  customArgsTemplate?: string;
  codexSandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  agyMode?: 'accept-edits' | 'auto' | 'plan';
  codebuddyPermissionMode?: 'acceptEdits' | 'auto' | 'plan' | 'bypassPermissions';
  claudePermissionMode?: 'acceptEdits' | 'plan' | 'bypassPermissions' | 'default';
  t3Provider?: string;
}

export interface PromptTemplateItem {
  id: string;
  name: string;
  description?: string;
  content: string;
  builtin?: boolean;
}

export interface AgentOptionItem {
  value: string;
  label: string;
  group?: string;
}

export interface AgentHealthStatus {
  agentId: string;
  kind: AgentKind;
  available: boolean;
  cliPath: string;
  version?: string;
  error?: string;
  detectedModels?: AgentOptionItem[];
  detectedProviders?: AgentOptionItem[];
  defaultModelHint?: string;
  loadingModels?: boolean;
  checkedAt?: string;
}

export interface TaskWorkStep {
  id: string;
  kind: 'command' | 'file' | 'search' | 'tool' | 'thinking' | 'mcp';
  title: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
}

export interface TaskRunMeta {
  agentName: string;
  agentKind: AgentKind;
  model?: string;
  reasoningEffort?: AgentConfig['reasoningEffort'];
  mode: DispatchMode;
  durationMs?: number;
}

export interface TaskMessage {
  role: 'user' | 'assistant' | 'system';
  text: string;
  createdAt: string;
  meta?: TaskRunMeta;
  steps?: TaskWorkStep[];
}

export interface TaskDeploymentRecord {
  id: string;
  taskId?: string;
  serviceId: string;
  serviceName: string;
  stack: ServiceStack;
  action: 'deploy' | 'rollback';
  status: 'queued' | 'running' | 'success' | 'failed' | 'cancelled';
  steps: PipelineStepState[];
  backupName?: string;
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  tailLog?: string;
}

export interface TriageVerdict {
  confidence: 'high' | 'medium' | 'low';
  ownerRole: WorkflowRoleKey;
  targetServiceId?: string;
  targetServiceName?: string;
  rootCause: string;
  suspectFiles?: string[];
  recommendedNext: 'escalate-to-fix' | 'assign-role' | 'wait-human';
  proposedComment?: string;
  submittedAt: string;
}

export interface BranchIntegrateResult {
  ok: boolean;
  strategy: 'merge-to-base' | 'create-pr';
  sourceBranch: string;
  targetBranch: string;
  mergedCommitHash?: string;
  pushed?: boolean;
  pullRequestUrl?: string;
  worktreeCleaned?: boolean;
  conflictFiles?: string[];
  summary: string;
  error?: string;
}

export interface DeployPlanStepExecution {
  order: number;
  serviceId: string;
  serviceName: string;
  action: ReleasePlanStep['action'];
  status: 'success' | 'failed' | 'skipped' | 'aborted';
  summary: string;
  backupName?: string;
  failedStep?: DeployStepId;
  tailLog?: string;
}

export interface DeployPlanRunResult {
  ok: boolean;
  summary: string;
  steps: DeployPlanStepExecution[];
  failedServiceName?: string;
  failedStep?: DeployStepId;
  tailLog?: string;
}

export interface DbQueryResult {
  ok: boolean;
  dbId: string;
  dbName: string;
  kind: DatabaseKind;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  truncated: boolean;
  durationMs: number;
  error?: string;
}

export interface HttpVerifyResult {
  ok: boolean;
  url: string;
  method: string;
  httpStatus?: number;
  statusMatched: boolean;
  bodyMatched: boolean;
  latencyMs: number;
  responsePreview: string;
  logDeltaClean?: boolean;
  newErrorLines?: string;
  error?: string;
}

export interface CaseSearchHit {
  taskId: string;
  issueKey: string;
  externalId: string;
  issueTitle: string;
  serviceName?: string;
  score: number;
  changedFiles: string[];
  summary: string;
  resolvedAt: string;
}

export interface AgentDeliveryMetrics {
  totalTasks: number;
  completedTasks: number;
  failedTasks: number;
  waitingApprovalTasks: number;
  autoDispatchedIssues: number;
  resolvedIssues: number;
  reopenedIssues: number;
  firstPassRate: number | null;
  avgDurationMs: number | null;
  approvalInterceptions: number;
  totalDeploys: number;
  deploySuccessRate: number | null;
}

export interface DeliveryTask {
  id: string;
  issueKey: string;
  externalId: string;
  sourceId: string;
  sourceName: string;
  sourceKind: SourceKind;
  issueTitle: string;
  issueUrl: string;
  agentId: string;
  agentName: string;
  agentKind: AgentKind;
  t3Provider?: string;
  model?: string;
  reasoningEffort?: AgentConfig['reasoningEffort'];
  ruleId?: string;
  ruleName?: string;
  promptTemplateId?: string;
  promptTemplateName?: string;
  primaryServiceId?: string;
  relatedServiceIds?: string[];
  repoPath: string;
  extraRepoPaths?: string[];
  workDir?: string;
  /** Snapshot of pre-existing dirty files before this task started (path -> status|size|mtime) to avoid showing unrelated repo changes */
  baselineDirtyFiles?: Record<string, string>;
  mode: DispatchMode;
  autonomyLevel: AutonomyLevel;
  gatesOverride?: Partial<SafetyGates>;
  baseBranch?: string;
  /** Concrete resolved branch name if baseBranch was 'HEAD' at task start */
  resolvedBaseBranch?: string;
  branchName?: string;
  /** Target branch name once the worktree branch has been cleanly integrated */
  integratedIntoBranch?: string;
  integratedCommitHash?: string;
  pullRequestUrl?: string;
  worktreeCleanedAt?: string;
  /** True once workspace_commit_push committed code in this task */
  hasCommittedCode?: boolean;
  /** Timestamp of latest successful post-deploy business verification */
  verifiedAt?: string;
  /** Structured triage result submitted by analyze-only stage */
  triageVerdict?: TriageVerdict;
  status: TaskStatus;
  phase: TaskPhase;
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
  runStartedAt?: string;
  lastDurationMs?: number;
  totalDurationMs?: number;
  summary?: string;
  streamingText?: string;
  streamingSteps?: TaskWorkStep[];
  error?: string;
  messages: TaskMessage[];
  rawLog?: string;
  /** Structured delivery cards */
  impact?: ImpactAnalysisResult;
  deployments: TaskDeploymentRecord[];
  deployRetries: number;
}

// ============================================================================
// MCP, Logs, Git & App Config
// ============================================================================

export interface McpRuntimeMetadata {
  version: number;
  pid: number;
  url: string;
  port: number;
  token: string;
  startedAt: string;
  bridgeScriptPath?: string;
}

export interface McpClientRegistrationStatus {
  client: 'claude' | 'codex' | 't3' | 'antigravity' | 'codebuddy' | 'cursor';
  label: string;
  configPath?: string;
  registered: boolean;
  installed?: boolean;
  snippet: string;
  note?: string;
}

export interface ConfigTransferSummary {
  sources: number;
  agents: number;
  servers: number;
  services: number;
  rules: number;
  environments: number;
  templates: number;
  includeSecrets: boolean;
}

export interface LogEntry {
  id: string;
  time: string;
  level: 'info' | 'warn' | 'error' | 'success';
  source: 'monitor' | 'agent' | 'source' | 'webhook' | 'mcp' | 'release' | 'approval' | 'system';
  message: string;
}

export interface MonitorStatus {
  running: boolean;
  checking: boolean;
  lastCheckAt: string | null;
  lastError: string | null;
  issueCount: number;
  activeDispatchCount: number;
  queuedDispatchCount: number;
  pendingApprovalCount: number;
  activeReleaseCount: number;
  webhookListening: boolean;
  webhookUrl: string | null;
  mcpListening: boolean;
  mcpUrl: string | null;
}

export interface GitBranchOption {
  name: string;
  isCurrent?: boolean;
  isRemote?: boolean;
}

export interface GitBranchesResult {
  ok: boolean;
  isGit: boolean;
  currentBranch: string;
  branches: GitBranchOption[];
  error?: string;
}

export interface GitChangedFile {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
  additions: number;
  deletions: number;
  staged?: boolean;
  binary?: boolean;
}

export interface GitDiffSummaryResult {
  ok: boolean;
  isGitRepo: boolean;
  workDir: string;
  branch?: string;
  files: GitChangedFile[];
  totalAdditions: number;
  totalDeletions: number;
  scope: 'working-tree' | 'branch-commits' | 'clean';
  scopeLabel?: string;
  baseRef?: string;
  error?: string;
}

export interface GitFileDiffResult {
  ok: boolean;
  filePath: string;
  diffText: string;
  truncated?: boolean;
  error?: string;
}

export interface AgentAutonomySettings {
  /** A: Automatically triage and dispatch new incoming issues */
  autoTriageNewIssues: boolean;
  /** B: Background watchdog polling deployed services & pulling logs on anomalies */
  autoWatchServices: boolean;
  /** Service health watchdog interval in minutes */
  serviceWatchIntervalMinutes: number;
  /** C: Automatically extract reusable memory suggestions from conversations & approvals */
  autoExtractMemory: boolean;
  /** D: Verify & auto-sync local MCP registration before dispatching supported engines */
  autoVerifyMcpOnDispatch: boolean;
  /** Automatically wake original thread when a resolved/closed issue is reopened by QA */
  autoResumeOnReopen?: boolean;
  /** Allow high-confidence triage verdicts to auto-escalate to worktree-fix or role-assign */
  autoEscalateTriage?: boolean;
  /** Legacy compatibility opt-in: expose raw DB password in prompt (default false; use env_db_query instead) */
  exposeRawDbCredentialsInPrompt?: boolean;
}

export type MemoryScope = 'global' | 'service' | 'repo' | 'source';

export interface MemoryEntry {
  id: string;
  rule: string;
  category: MemorySuggestion['category'];
  scope: MemoryScope;
  scopeTargetId?: string;
  scopeLabel?: string;
  enabled: boolean;
  sourceTaskId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ServiceAlertRecord {
  id: string;
  serviceId: string;
  serviceName: string;
  stack: ServiceStack;
  status: 'stopped' | 'degraded';
  summary: string;
  errorHighlight?: string;
  tailLog?: string;
  detectedAt: string;
  updatedAt: string;
  acknowledged: boolean;
  recoveredAt?: string;
  investigateTaskId?: string;
  /** Correlated deployment within 15 minutes prior to anomaly detection */
  suspectDeploymentId?: string;
  suspectTaskId?: string;
  suspectIssueExternalId?: string;
  suspectBackupName?: string;
}

export interface MemorySuggestion {
  id: string;
  rule: string;
  category: 'routing' | 'deploy' | 'code' | 'workflow' | 'general';
  scope?: MemoryScope;
  scopeTargetId?: string;
  scopeLabel?: string;
  reason: string;
  sourceTaskId?: string;
  createdAt: string;
}

export interface AgentMcpCheckResult {
  agentId: string;
  kind: AgentKind;
  mcpServerListening: boolean;
  registered: boolean;
  autoRegistered?: boolean;
  canAutoRegister: boolean;
  configPath?: string;
  message: string;
}

export type LlmProtocol = 'openai-compatible' | 'anthropic' | 'google';

export type LlmUsageFeature = 'triage' | 'log_summary' | 'memory' | 'note_polish' | 'test';

export interface LlmFeatureUsage {
  calls: number;
  totalTokens: number;
}

export interface LlmUsageStats {
  totalCalls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  lastModel?: string;
  lastProtocol?: LlmProtocol;
  lastUsedAt?: string;
  byFeature: Record<LlmUsageFeature, LlmFeatureUsage>;
}

export interface LlmHelperConfig {
  enabled: boolean;
  /** OpenAI-compatible (/chat/completions), Anthropic (/v1/messages), or Google Gemini (v1beta) */
  protocol: LlmProtocol;
  baseUrl: string;
  /** Encrypted via Electron safeStorage at rest; stripped on secretless export */
  apiKey?: string;
  model: string;
  enableForTriage: boolean;
  enableForLogSummary: boolean;
  enableForMemoryExtract: boolean;
  enableForNotePolish: boolean;
  timeoutMs?: number;
}

export interface LlmConnectionTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
  model?: string;
  error?: string;
}

export interface AppConfig {
  sources: IssueSourceConfig[];
  agents: AgentConfig[];
  defaultAgentId: string;
  servers: ServerConnectionConfig[];
  services: ServiceAsset[];
  rules: RoutePolicyRule[];
  environments: ProjectEnvProfile[];
  /** Optional lightweight read-only LLM API helper (triage, log summary, memory extract, note polish) */
  llm?: LlmHelperConfig;
  /** Freeform natural-language preferences & team conventions (CLAUDE.md-style global memory) */
  agentMemory?: string;
  /** Scoped structured memory entries (global / service / repo / source) */
  memoryEntries?: MemoryEntry[];
  /** Proactive Agent autonomy features (auto-triage, service watchdog, auto-memory, MCP verify) */
  autonomy: AgentAutonomySettings;
  policy: {
    /** Global master kill switch (AND semantics with per-rule autoTriggerOnNewIssue and full-auto) */
    allowAutonomousExecution: boolean;
    defaultAutonomyLevel: AutonomyLevel;
    gates: SafetyGates;
  };
  monitor: {
    enabled: boolean;
    pollIntervalMinutes: number;
    notifyOnAdded: boolean;
    notifyOnStatusChange: boolean;
  };
  webhook: {
    enabled: boolean;
    port: number;
  };
  mcp: {
    enabled: boolean;
    preferredPort: number;
    autoSyncBridge: boolean;
  };
  toast: {
    durationSeconds: number;
    playSound: boolean;
    notifyOnTaskFinished: boolean;
    notifyOnApprovalRequired: boolean;
  };
  dispatch: {
    defaultRepoPath: string;
    extraRepoPaths: string[];
    defaultMode: DispatchMode;
    maxConcurrent: number;
    defaultWorktreeBase: string;
    /** Auto-cleanup clean worktrees of finished tasks after N hours (default 72, 0 disables) */
    worktreeRetentionHours?: number;
    /** Hard wall-clock timeout per turn in minutes (default 30, 0 disables) */
    taskTimeoutMinutes?: number;
    /** Idle heartbeat timeout in minutes without stream/MCP activity (default 12, 0 disables) */
    idleTimeoutMinutes?: number;
    defaultPromptTemplate: string;
    promptTemplates: PromptTemplateItem[];
    defaultPromptTemplateId: string;
  };
  app: {
    theme: ThemeMode;
    openAtLogin: boolean;
    minimizeToTray: boolean;
  };
}

export interface ToastTaskEvent {
  taskId: string;
  issueKey: string;
  externalId: string;
  sourceName: string;
  issueTitle: string;
  agentName: string;
  status: 'completed' | 'failed';
  branchName?: string;
  summary?: string;
  error?: string;
}

export interface ToastApprovalEvent {
  approvalId: string;
  taskId: string;
  kind: ApprovalKind;
  title: string;
  reason: string;
  services?: string[];
  files?: string[];
  options?: ApprovalOption[];
}

export interface ToastServiceAlertEvent {
  alertId: string;
  serviceId: string;
  serviceName: string;
  status: 'stopped' | 'degraded';
  summary: string;
  errorHighlight?: string;
  suspectTaskId?: string;
  suspectIssueExternalId?: string;
  suspectBackupName?: string;
}

export interface ToastPayload {
  id: string;
  kind: 'issue' | 'task' | 'approval' | 'service_alert';
  title: string;
  subtitle: string;
  durationSeconds: number;
  playSound: boolean;
  theme: ResolvedTheme;
  events: IssueChangeEvent[];
  taskEvent?: ToastTaskEvent;
  approvalEvent?: ToastApprovalEvent;
  serviceAlertEvent?: ToastServiceAlertEvent;
}

export interface DeployStreamLogPayload {
  deploymentId: string;
  serviceId: string;
  serviceName: string;
  taskId?: string;
  entry: DeployLogEntry;
}

export type IssueTimelineEventKind =
  | 'discovered'
  | 'triaged'
  | 'dispatched'
  | 'commit_push'
  | 'branch_integrated'
  | 'deploy'
  | 'verified'
  | 'rollback'
  | 'approval_request'
  | 'approval_decision'
  | 'resolve'
  | 'assign'
  | 'reopened'
  | 'park'
  | 'task_finished';

export interface IssueTimelineEventMeta {
  branch?: string;
  commitHash?: string;
  pushed?: boolean;
  files?: string[];
  serviceName?: string;
  backupName?: string;
  assignedTo?: string;
  resolution?: string;
  resolvedBuild?: string;
  consumed?: number;
  resumeAt?: string | null;
  via?: 'manual' | 'mcp' | 'web-form' | 'agent' | 'auto';
  mode?: DispatchMode;
  autonomyLevel?: AutonomyLevel;
  agentName?: string;
}

export interface IssueTimelineEvent {
  id: string;
  issueKey: string;
  kind: IssueTimelineEventKind;
  status: 'info' | 'success' | 'warn' | 'error';
  title: string;
  summary?: string;
  detail?: string;
  taskId?: string;
  actor?: string;
  createdAt: string;
  meta?: IssueTimelineEventMeta;
}

export interface AgentiSnapshot {
  config: AppConfig;
  issues: IssueItem[];
  parkedIssues: Record<string, ParkedIssueInfo>;
  workflowPrefs: WorkflowPreferences;
  tasks: DeliveryTask[];
  approvals: ApprovalRecord[];
  recentDeployments: TaskDeploymentRecord[];
  serviceAlerts: ServiceAlertRecord[];
  memorySuggestions: MemorySuggestion[];
  issueEvents: Record<string, IssueTimelineEvent[]>;
  mcpClientStatuses: McpClientRegistrationStatus[];
  llmUsage?: LlmUsageStats;
  logs: LogEntry[];
  status: MonitorStatus;
}

export interface WorkspaceScanSummary {
  ok: boolean;
  rootDir: string;
  discoveredCount: number;
  addedCount: number;
  skippedCount: number;
  /** True when scan was restricted to match existing server-bound services */
  scopedToServer?: boolean;
  /** Count of server-bound services matched during scan */
  matchedCount?: number;
  /** Count of local modules ignored because they are not registered on a server (or are pure libs) */
  unmatchedCount?: number;
  serviceNames: string[];
  warnings: string[];
  error?: string;
}

export interface AgentiApi {
  platform: string;
  getSnapshot: () => Promise<AgentiSnapshot>;
  getResolvedTheme: () => Promise<ResolvedTheme>;
  onThemeChanged: (cb: (theme: ResolvedTheme) => void) => () => void;
  saveConfig: (config: AppConfig) => Promise<{ ok: boolean; config: AppConfig; error?: string }>;
  exportConfig: (options?: { includeSecrets?: boolean }) => Promise<{
    ok: boolean;
    canceled?: boolean;
    filePath?: string;
    summary?: ConfigTransferSummary;
    error?: string;
  }>;
  importConfig: () => Promise<{
    ok: boolean;
    canceled?: boolean;
    filePath?: string;
    summary?: ConfigTransferSummary;
    config?: AppConfig;
    error?: string;
  }>;
  testSource: (source: IssueSourceConfig) => Promise<{ ok: boolean; message: string; count?: number }>;
  getSourceUsers: (params: {
    sourceId: string;
    force?: boolean;
  }) => Promise<{ ok: boolean; users: IssueUserOption[]; warning?: string; error?: string }>;
  checkNow: () => Promise<{ ok: boolean; issueCount?: number; changes?: number; error?: string }>;
  toggleMonitor: (enabled: boolean) => Promise<MonitorStatus>;
  getIssueDetail: (issueKey: string) => Promise<{ ok: boolean; detail?: IssueDetail; error?: string }>;
  parkIssue: (params: {
    issueKey: string;
    note?: string;
    resumeAt?: string | null;
  }) => Promise<{ ok: boolean; parked?: ParkedIssueInfo; error?: string }>;
  unparkIssue: (issueKey: string) => Promise<{ ok: boolean; error?: string }>;
  getIssueWorkflowMeta: (params: {
    issueKey: string;
    taskId?: string;
  }) => Promise<{ ok: boolean; meta?: IssueWorkflowMeta; error?: string }>;
  handoffIssue: (params: IssueHandoffRequest) => Promise<IssueHandoffResult>;
  handoffIssueViaAgent: (params: IssueHandoffRequest) => Promise<IssueHandoffResult>;
  setDefaultWorkflowAssignee: (params: {
    sourceId: string;
    action: IssueHandoffAction;
    contact: IssueUserOption | null;
  }) => Promise<{ ok: boolean; error?: string }>;
  saveRoleAssignee: (params: {
    sourceId: string;
    entry: Omit<RoleAssigneeEntry, 'id'> & { id?: string };
  }) => Promise<{ ok: boolean; entry?: RoleAssigneeEntry; error?: string }>;
  deleteRoleAssignee: (params: {
    sourceId: string;
    entryId: string;
  }) => Promise<{ ok: boolean }>;
  dispatchIssue: (params: {
    issueKey: string;
    ruleId?: string;
    agentId?: string;
    primaryServiceId?: string;
    repoPath?: string;
    extraRepoPaths?: string[];
    mode?: DispatchMode;
    autonomyLevel?: AutonomyLevel;
    baseBranch?: string;
    promptTemplateId?: string;
    extraPrompt?: string;
  }) => Promise<{ ok: boolean; task?: DeliveryTask; error?: string }>;
  startChatTask: (params: {
    prompt: string;
    agentId?: string;
    t3Provider?: string;
    model?: string;
    reasoningEffort?: AgentConfig['reasoningEffort'];
    mode?: DispatchMode;
    autonomyLevel?: AutonomyLevel;
    repoPath?: string;
    serviceId?: string;
    baseBranch?: string;
  }) => Promise<{ ok: boolean; task?: DeliveryTask; error?: string }>;
  scanWorkspace: (rootDir: string) => Promise<WorkspaceScanSummary>;
  refreshTask: (taskId: string) => Promise<{ ok: boolean; task?: DeliveryTask; error?: string }>;
  continueTaskWithAgent: (params: {
    taskId: string;
    agentId: string;
    t3Provider?: string;
    mode?: DispatchMode;
    model?: string;
    reasoningEffort?: AgentConfig['reasoningEffort'];
    message?: string;
    startFresh?: boolean;
  }) => Promise<{ ok: boolean; task?: DeliveryTask; error?: string }>;
  stopTask: (taskId: string) => Promise<{ ok: boolean; error?: string; warning?: string }>;
  deleteTask: (taskId: string) => Promise<void>;
  clearTasks: () => Promise<void>;
  openInAgent: (taskId: string) => Promise<{ ok: boolean; error?: string }>;
  approveRequest: (params: {
    approvalId: string;
    userNote?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  rejectRequest: (params: {
    approvalId: string;
    userNote?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  dismissApproval: (params: {
    approvalId: string;
    userNote?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  detectImpact: (params: {
    serviceIds?: string[];
    repoPaths?: string[];
    workMode?: DispatchMode;
    isWorktree?: boolean;
  }) => Promise<{ ok: boolean; impact?: ImpactAnalysisResult; error?: string }>;
  getDependencyGraph: () => Promise<{ ok: boolean; edges: DependencyEdge[] }>;
  testServerConnection: (server: ServerConnectionConfig) => Promise<{
    ok: boolean;
    message: string;
    dockerVersion?: string;
  }>;
  syncStartShServices: (params: {
    serverId: string;
    containerName: string;
    startShPath: string;
  }) => Promise<{ ok: boolean; services?: StartShServiceItem[]; error?: string }>;
  inspectService: (serviceId: string) => Promise<{ ok: boolean; inspect?: ServiceInspectResult; error?: string }>;
  dryRunDeploy: (serviceId: string) => Promise<{ ok: boolean; plan?: DeployPlan; error?: string }>;
  runDeploy: (params: {
    serviceId: string;
    taskId?: string;
    skipBuild?: boolean;
    skipHealthCheck?: boolean;
    installLocally?: boolean;
  }) => Promise<DeployResult>;
  listServiceBackups: (serviceId: string) => Promise<{ ok: boolean; backups?: BackupEntry[]; error?: string }>;
  rollbackService: (params: {
    serviceId: string;
    backupName?: string;
    latest?: boolean;
    taskId?: string;
  }) => Promise<DeployResult>;
  checkServiceStatus: (serviceId: string) => Promise<{ ok: boolean; status?: ServiceRuntimeStatus; error?: string }>;
  fetchServiceLogs: (params: {
    serviceId: string;
    lines?: number;
  }) => Promise<{ ok: boolean; logs?: string; error?: string }>;
  listGitBranches: (repoPath: string) => Promise<GitBranchesResult>;
  getRepoDiffSummary: (
    workDir: string,
    baseBranch?: string,
    baselineDirtyFiles?: Record<string, string>,
  ) => Promise<GitDiffSummaryResult>;
  getRepoFileDiff: (params: {
    workDir: string;
    filePath: string;
    scope: 'working-tree' | 'branch-commits';
    baseRef?: string;
  }) => Promise<GitFileDiffResult>;
  checkAgentsHealth: (
    agents?: AgentConfig[],
    options?: { force?: boolean },
  ) => Promise<AgentHealthStatus[]>;
  testLlmConnection: (llm: LlmHelperConfig) => Promise<LlmConnectionTestResult>;
  resetLlmUsage: () => Promise<{ ok: boolean }>;
  polishHandoffNote: (params: {
    issueKey: string;
    taskId?: string;
    action: IssueHandoffAction;
    assignedToLabel?: string;
    resolution?: string;
    draftComment?: string;
  }) => Promise<{ ok: boolean; note?: string; error?: string }>;
  onAgentHealthUpdated: (cb: (items: AgentHealthStatus[]) => void) => () => void;
  getMcpRegistrationStatus: () => Promise<McpClientRegistrationStatus[]>;
  registerMcpClient: (
    client: McpClientRegistrationStatus['client'],
  ) => Promise<{ ok: boolean; message: string; statuses?: McpClientRegistrationStatus[] }>;
  verifyAgentMcp: (
    agentId: string,
    options?: { autoFix?: boolean },
  ) => Promise<AgentMcpCheckResult>;
  runServiceWatchNow: () => Promise<{ ok: boolean; checked: number; alertCount: number; error?: string }>;
  investigateServiceAlert: (alertId: string) => Promise<{ ok: boolean; task?: DeliveryTask; error?: string }>;
  dismissServiceAlert: (alertId: string) => Promise<{ ok: boolean }>;
  acceptMemorySuggestion: (suggestionId: string) => Promise<{ ok: boolean }>;
  dismissMemorySuggestion: (suggestionId: string) => Promise<{ ok: boolean }>;
  integrateTaskBranch: (params: {
    taskId: string;
    targetBranch?: string;
    strategy?: 'merge-to-base' | 'create-pr';
    push?: boolean;
    cleanupWorktree?: boolean;
  }) => Promise<BranchIntegrateResult>;
  cleanupTaskWorktree: (params: {
    taskId: string;
    force?: boolean;
  }) => Promise<{ ok: boolean; message: string; error?: string }>;
  escalateTaskToFix: (params: {
    taskId: string;
    serviceId?: string;
  }) => Promise<{ ok: boolean; task?: DeliveryTask; error?: string }>;
  runDeployPlan: (params: {
    taskId?: string;
    serviceIds?: string[];
    skipHealthCheck?: boolean;
  }) => Promise<DeployPlanRunResult>;
  openPath: (targetPath: string) => Promise<void>;
  openExternal: (url: string) => Promise<void>;
  selectFolder: () => Promise<string | null>;
  selectFile: () => Promise<string | null>;
  clearLogs: () => Promise<void>;
  onStateUpdated: (cb: (snapshot: AgentiSnapshot) => void) => () => void;
  onDeployLog: (cb: (payload: DeployStreamLogPayload) => void) => () => void;
  onFocusIssue: (cb: (issueKey: string) => void) => () => void;
  onFocusTask: (cb: (taskId: string) => void) => () => void;
  // Toast window bridge
  onToastPayload: (cb: (payload: ToastPayload) => void) => () => void;
  toastReady: () => void;
  toastClose: () => void;
  toastSetPaused: (paused: boolean) => void;
  toastOpenIssue: (issueKey?: string) => void;
  toastOpenTask: (taskId: string) => void;
  toastDispatchIssue: (issueKey: string) => Promise<{ ok: boolean; error?: string }>;
  toastParkIssue: (issueKey: string) => Promise<{ ok: boolean; error?: string }>;
  toastApproveRequest: (approvalId: string, userNote?: string) => Promise<{ ok: boolean; error?: string }>;
  toastRejectRequest: (approvalId: string, userNote?: string) => Promise<{ ok: boolean; error?: string }>;
  toastDismissApproval: (approvalId: string, userNote?: string) => Promise<{ ok: boolean; error?: string }>;
  toastInvestigateServiceAlert: (alertId: string) => Promise<{ ok: boolean; error?: string }>;
  toastRollbackServiceAlert: (
    serviceId: string,
    alertId: string,
  ) => Promise<{ ok: boolean; summary?: string; error?: string }>;
}

declare global {
  interface Window {
    agenti: AgentiApi;
  }
}
