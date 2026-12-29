import type {
  BackupEntry,
  BuildArtifact,
  DeployPlan,
  DeployStepId,
  DeployTargetKind,
  PipelineStepState,
  ServerConnectionConfig,
  ServiceAsset,
  ServiceRuntimeStatus,
  UploadProgress,
} from '../../../shared/types';

export interface DeployContext {
  server: ServerConnectionConfig;
  signal?: AbortSignal;
  skipHealthCheck?: boolean;
  steps: PipelineStepState[];
  setStep: (id: DeployStepId, status: PipelineStepState['status'], message?: string) => void;
  setActiveStep: (id: DeployStepId) => void;
  onLog: (level: 'info' | 'warn' | 'error' | 'success' | 'cmd', text: string, step?: DeployStepId) => void;
  onUploadProgress?: (progress: UploadProgress) => void;
}

export interface TargetDeployOutcome {
  backupName?: string;
  pid?: string;
  port?: number;
  warning?: string;
  summary: string;
}

export interface IDeployTarget {
  readonly kind: DeployTargetKind;
  dryRun(service: ServiceAsset, server?: ServerConnectionConfig, artifact?: BuildArtifact): Promise<DeployPlan>;
  deploy(service: ServiceAsset, artifact: BuildArtifact, ctx: DeployContext): Promise<TargetDeployOutcome>;
  listBackups(service: ServiceAsset, server: ServerConnectionConfig): Promise<BackupEntry[]>;
  rollback(service: ServiceAsset, backup: BackupEntry, ctx: DeployContext): Promise<TargetDeployOutcome>;
  checkStatus(service: ServiceAsset, server: ServerConnectionConfig): Promise<ServiceRuntimeStatus>;
  fetchLogs(service: ServiceAsset, server: ServerConnectionConfig, lines?: number): Promise<string>;
}
