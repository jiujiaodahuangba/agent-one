import type {
  BuildArtifact,
  DeployStepId,
  ServiceAsset,
  ServiceInspectResult,
  ServiceStack,
} from '../../../shared/types';

export interface BuildContext {
  signal?: AbortSignal;
  /** Override build action (e.g. `mvn install` when building a shared dependency library) */
  installLocally?: boolean;
  onLog: (level: 'info' | 'warn' | 'error' | 'success' | 'cmd', text: string, step?: DeployStepId) => void;
}

export interface IArtifactBuilder {
  readonly stack: ServiceStack;
  inspect(service: ServiceAsset): Promise<ServiceInspectResult>;
  build(service: ServiceAsset, ctx: BuildContext): Promise<BuildArtifact>;
  /** Resolve existing pre-built artifact without re-building (used when skipBuild=true) */
  locateExistingArtifact?(service: ServiceAsset): Promise<BuildArtifact>;
}
