import type { ServiceAsset } from '../../shared/types';

export function computeReleaseTargetLockKey(service: ServiceAsset): string {
  if (!service.deploy) {
    return `local:${service.id}`;
  }
  const serverId = service.deploy.serverId || 'default';
  if (service.deploy.kind === 'docker-start-sh' && service.deploy.dockerStartSh) {
    const s = service.deploy.dockerStartSh;
    return `ssh:${serverId}:docker:${s.containerName}:${s.serviceName}`;
  }
  if (service.deploy.kind === 'ssh-static-web' && service.deploy.sshStaticWeb) {
    return `ssh:${serverId}:static:${service.deploy.sshStaticWeb.remoteDeployDir}`;
  }
  if (service.deploy.kind === 'node-runtime' && service.deploy.nodeRuntime) {
    const n = service.deploy.nodeRuntime;
    return `ssh:${serverId}:node:${n.runtime}:${n.serviceOrContainerName || n.remoteAppDir}`;
  }
  return `ssh:${serverId}:service:${service.id}`;
}

/**
 * Per-target FIFO mutex queue guaranteeing that concurrent defect tasks targeting
 * the same remote service/container serialize their releases safely without collisions.
 */
export class ReleaseQueue {
  private tails = new Map<string, Promise<unknown>>();
  private activeCount = new Map<string, number>();

  isBusy(lockKey: string): boolean {
    return (this.activeCount.get(lockKey) || 0) > 0;
  }

  getQueueDepth(lockKey: string): number {
    return this.activeCount.get(lockKey) || 0;
  }

  getTotalActive(): number {
    let sum = 0;
    for (const c of this.activeCount.values()) sum += c;
    return sum;
  }

  enqueue<T>(
    lockKey: string,
    work: () => Promise<T>,
    onQueued?: (position: number) => void,
  ): Promise<T> {
    const prevCount = this.activeCount.get(lockKey) || 0;
    this.activeCount.set(lockKey, prevCount + 1);
    if (prevCount > 0) {
      onQueued?.(prevCount);
    }

    const prevTail = this.tails.get(lockKey) || Promise.resolve();
    const runPromise = prevTail
      .catch(() => undefined)
      .then(() => work());

    const trackedTail = runPromise.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(lockKey, trackedTail);

    return runPromise.finally(() => {
      const nextCount = (this.activeCount.get(lockKey) || 1) - 1;
      if (nextCount <= 0) {
        this.activeCount.delete(lockKey);
        if (this.tails.get(lockKey) === trackedTail) {
          this.tails.delete(lockKey);
        }
      } else {
        this.activeCount.set(lockKey, nextCount);
      }
    });
  }
}
