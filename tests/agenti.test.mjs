import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

// Compiled CommonJS outputs from `npm run build:main`
const policyMod = await import('../dist-electron/shared/policy.js');
const impactMod = await import('../dist-electron/main/release-engine/impactAnalyzer.js');
const queueMod = await import('../dist-electron/main/release-engine/releaseQueue.js');
const engineMod = await import('../dist-electron/main/release-engine/releaseEngine.js');
const gitMod = await import('../dist-electron/main/release-engine/gitService.js');
const gateMod = await import('../dist-electron/main/mcp/policyGate.js');
const mcpMod = await import('../dist-electron/main/mcp/mcpServer.js');
const promptMod = await import('../dist-electron/shared/promptDefaults.js');
const runtimePromptMod = await import('../dist-electron/main/agent-runtime/prompt.js');
const scannerMod = await import('../dist-electron/main/workspaceScanner.js');
const triageMod = await import('../dist-electron/main/triageEngine.js');
const memoryMod = await import('../dist-electron/main/memoryExtractor.js');
const mcpRegMod = await import('../dist-electron/main/agent-runtime/mcpRegistrar.js');
const runnerMod = await import('../dist-electron/main/agent-runtime/runner.js');
const timelineMod = await import('../dist-electron/shared/issueTimeline.js');
const approvalOptsMod = await import('../dist-electron/shared/approvalOptions.js');
const dispatchQueueMod = await import('../dist-electron/main/dispatchQueue.js');
const cliMod = await import('../dist-electron/main/agent-runtime/cli.js');
const sqlGuardMod = await import('../dist-electron/main/env-tools/sqlGuard.js');
const httpVerifyMod = await import('../dist-electron/main/env-tools/httpVerify.js');
const caseSearchMod = await import('../dist-electron/shared/caseSearch.js');
const metricsMod = await import('../dist-electron/shared/agentMetrics.js');
const formattersMod = await import('../dist-electron/shared/formatters.js');
const llmMod = await import('../dist-electron/main/llmHelper.js');

const {
  DEFAULT_SAFETY_GATES,
  evaluatePolicyGate,
  shouldAutoTriggerRule,
} = policyMod.default || policyMod;
const { analyzeWorkspaceImpact, buildServiceDependencyGraph } = impactMod.default || impactMod;
const { ReleaseQueue } = queueMod.default || queueMod;
const { ReleaseEngine } = engineMod.default || engineMod;
const {
  commitAndPushSelectedFiles,
  integrateWorktreeToTargetBranch,
  safeRemoveGitWorktree,
} = gitMod.default || gitMod;
const { PolicyGateRuntime } = gateMod.default || gateMod;
const { AgentiMcpServer, AGENTI_MCP_TOOLS } = mcpMod.default || mcpMod;
const { createDefaultPromptTemplates, DEFAULT_PROMPT_TEMPLATE_ID, FULL_AUTO_MCP_TEMPLATE } =
  promptMod.default || promptMod;
const {
  buildDeliveryPrompt,
  buildFreeformAgentPrompt,
  buildApprovalResumeMessage,
} = runtimePromptMod.default || runtimePromptMod;
const { discoverWorkspaceServices, candidateToServiceAsset, matchCandidateToServerService } =
  scannerMod.default || scannerMod;
const { triageIncomingIssue } = triageMod.default || triageMod;
const { extractErrorHighlightFromLogs, extractMemoryCandidatesFromText, appendRuleToAgentMemory } =
  memoryMod.default || memoryMod;
const { verifyOrAutoRegisterAgentMcp } = mcpRegMod.default || mcpRegMod;
const { captureRepoDirtyBaseline, getRepoDiffSummary } = runnerMod.default || runnerMod;
const { validateReadOnlySql, validateReadOnlyRedisCommand, clampRowLimit } =
  sqlGuardMod.default || sqlGuardMod;
const { runHttpVerifyProbe, isUrlAllowedForVerify } = httpVerifyMod.default || httpVerifyMod;
const { searchSimilarHistoricalCases } = caseSearchMod.default || caseSearchMod;
const { selectScopedMemoriesForTask, computeAgentDeliveryMetrics } = metricsMod.default || metricsMod;
const {
  normalizeLlmBaseUrl,
  normalizeLlmEndpoint,
  createEmptyLlmUsageStats,
  accumulateLlmUsage,
  requestLlmChat,
  testLlmConnection,
  enhanceTriageWithLlm,
  summarizeErrorLogWithLlm,
  extractMemoryWithLlm,
  polishHandoffNoteWithLlm,
} = llmMod.default || llmMod;

function makeTempDir(prefix) {
  const baseTmp = fs.existsSync(os.tmpdir()) ? fs.realpathSync(os.tmpdir()) : os.tmpdir();
  return fs.mkdtempSync(path.join(baseTmp, `agenti-test-${prefix}-`));
}

// ============================================================================
// 1. PolicyGate & Master Kill Switch Matrix
// ============================================================================
test('PolicyGate matrix enforces master switch, autonomy levels, SQL/multi-service gates, and retries', () => {
  assert.equal(shouldAutoTriggerRule(false, { enabled: true, autoTriggerOnNewIssue: true }), false);
  assert.equal(shouldAutoTriggerRule(true, { enabled: true, autoTriggerOnNewIssue: false }), false);
  assert.equal(shouldAutoTriggerRule(true, { enabled: false, autoTriggerOnNewIssue: true }), false);
  assert.equal(shouldAutoTriggerRule(true, { enabled: true, autoTriggerOnNewIssue: true }), true);

  // analyze-only is always hard deny even if token is presented
  const roRes = evaluatePolicyGate({
    tool: 'deploy_run',
    globalAllowAutonomous: true,
    autonomyLevel: 'analyze-only',
    gates: DEFAULT_SAFETY_GATES,
    hasValidApprovalToken: true,
  });
  assert.equal(roRes.decision, 'deny');

  // approve-before-push stops git push
  const abpRes = evaluatePolicyGate({
    tool: 'workspace_commit_push',
    globalAllowAutonomous: true,
    autonomyLevel: 'approve-before-push',
    gates: DEFAULT_SAFETY_GATES,
    hasValidApprovalToken: false,
    explicitFiles: ['src/App.java'],
  });
  assert.equal(abpRes.decision, 'require_approval');
  assert.equal(abpRes.approvalKind, 'git-push');

  // approve-before-release allows clean push, blocks deploy_run
  const abrPush = evaluatePolicyGate({
    tool: 'workspace_commit_push',
    globalAllowAutonomous: true,
    autonomyLevel: 'approve-before-release',
    gates: DEFAULT_SAFETY_GATES,
    hasValidApprovalToken: false,
    explicitFiles: ['src/Service.java'],
  });
  assert.equal(abrPush.decision, 'allow');

  const abrDeploy = evaluatePolicyGate({
    tool: 'deploy_run',
    globalAllowAutonomous: true,
    autonomyLevel: 'approve-before-release',
    gates: DEFAULT_SAFETY_GATES,
    hasValidApprovalToken: false,
  });
  assert.equal(abrDeploy.decision, 'require_approval');
  assert.equal(abrDeploy.approvalKind, 'deploy');

  // full-auto allows clean single-service deploy
  const faClean = evaluatePolicyGate({
    tool: 'deploy_run',
    globalAllowAutonomous: true,
    autonomyLevel: 'full-auto',
    gates: DEFAULT_SAFETY_GATES,
    hasValidApprovalToken: false,
    targetServiceCount: 1,
  });
  assert.equal(faClean.decision, 'allow');

  // full-auto stops on SQL / sensitive config change
  const faSql = evaluatePolicyGate({
    tool: 'workspace_commit_push',
    globalAllowAutonomous: true,
    autonomyLevel: 'full-auto',
    gates: DEFAULT_SAFETY_GATES,
    hasValidApprovalToken: false,
    explicitFiles: ['db/migration/V2__add_col.sql'],
  });
  assert.equal(faSql.decision, 'require_approval');
  assert.ok(faSql.riskSignals.includes('sql_or_ddl_changed'));

  // full-auto stops on multi-service impact when multiServiceMode = require-approval
  const faMulti = evaluatePolicyGate({
    tool: 'deploy_run',
    globalAllowAutonomous: true,
    autonomyLevel: 'full-auto',
    gates: { ...DEFAULT_SAFETY_GATES, multiServiceMode: 'require-approval' },
    hasValidApprovalToken: false,
    targetServiceCount: 2,
  });
  assert.equal(faMulti.decision, 'require_approval');
  assert.equal(faMulti.approvalKind, 'multi-service-deploy');

  // Global kill switch downgrades full-auto to require_approval
  const killSwitch = evaluatePolicyGate({
    tool: 'deploy_run',
    globalAllowAutonomous: false,
    autonomyLevel: 'full-auto',
    gates: DEFAULT_SAFETY_GATES,
    hasValidApprovalToken: false,
    targetServiceCount: 1,
  });
  assert.equal(killSwitch.decision, 'require_approval');

  // Unmerged worktree deploy gate
  const wtBlocked = evaluatePolicyGate({
    tool: 'deploy_run',
    globalAllowAutonomous: true,
    autonomyLevel: 'full-auto',
    gates: { ...DEFAULT_SAFETY_GATES, blockUnmergedWorktreeDeploy: true },
    hasValidApprovalToken: false,
    isWorktreeBranch: true,
  });
  assert.equal(wtBlocked.decision, 'require_approval');
  assert.ok(wtBlocked.riskSignals.includes('unmerged_worktree_branch'));

  // Max retries circuit breaker
  const retryBlocked = evaluatePolicyGate({
    tool: 'deploy_run',
    globalAllowAutonomous: true,
    autonomyLevel: 'full-auto',
    gates: { ...DEFAULT_SAFETY_GATES, maxDeployRetriesPerTask: 2 },
    hasValidApprovalToken: false,
    deployRetriesUsed: 3,
  });
  assert.equal(retryBlocked.decision, 'require_approval');
});

// ============================================================================
// 2. ImpactAnalyzer (Maven pom.xml + Frontend package.json + Manual + Topo + Cycle)
// ============================================================================
test('ImpactAnalyzer parses pom.xml & package.json dependencies, computes topo release order, and detects cycles', async () => {
  const root = makeTempDir('impact');
  try {
    const sdkDir = path.join(root, 'platform-sdk');
    const bizDir = path.join(root, 'biz-service');
    const uiKitDir = path.join(root, 'shared-ui');
    const webDir = path.join(root, 'admin-web');
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.mkdirSync(bizDir, { recursive: true });
    fs.mkdirSync(uiKitDir, { recursive: true });
    fs.mkdirSync(webDir, { recursive: true });

    fs.writeFileSync(
      path.join(sdkDir, 'pom.xml'),
      `<project>
        <groupId>com.example</groupId>
        <artifactId>platform-client</artifactId>
        <version>1.0.0-SNAPSHOT</version>
      </project>`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(bizDir, 'pom.xml'),
      `<project>
        <groupId>com.example</groupId>
        <artifactId>biz-server</artifactId>
        <dependencies>
          <dependency>
            <groupId>com.example</groupId>
            <artifactId>platform-client</artifactId>
          </dependency>
        </dependencies>
      </project>`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(uiKitDir, 'package.json'),
      JSON.stringify({ name: '@example/ui-kit', version: '1.0.0' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(webDir, 'package.json'),
      JSON.stringify({
        name: '@example/admin-web',
        dependencies: { '@example/ui-kit': 'workspace:*', vue: '^3.5.0' },
      }),
      'utf8',
    );

    const services = [
      {
        id: 'svc-sdk',
        name: 'platform-sdk',
        enabled: true,
        stack: 'maven',
        libraryOnly: true,
        build: { stack: 'maven', repoPath: sdkDir },
      },
      {
        id: 'svc-biz',
        name: 'biz-service',
        enabled: true,
        stack: 'maven',
        build: { stack: 'maven', repoPath: bizDir },
        deploy: {
          kind: 'docker-start-sh',
          serverId: 'srv-1',
          enableBackup: true,
          keepBackups: 5,
          verifyMd5: true,
          dockerStartSh: {
            containerName: 'app_box',
            startShPath: '/data/webapps/start.sh',
            baseDir: '/data/webapps',
            jarDir: '/data/webapps/jars',
            logDir: '/data/webapps/logs',
            serviceName: 'biz-service',
            jarName: 'biz-server.jar',
            port: 8080,
            preCheck: true,
            startupKeyword: 'Started ',
            startupTimeoutSec: 90,
          },
        },
      },
      {
        id: 'svc-uikit',
        name: 'shared-ui',
        enabled: true,
        stack: 'frontend',
        libraryOnly: true,
        build: { stack: 'frontend', repoPath: uiKitDir },
      },
      {
        id: 'svc-web',
        name: 'admin-web',
        enabled: true,
        stack: 'frontend',
        manualDependsOn: ['svc-biz'],
        build: { stack: 'frontend', repoPath: webDir, node: { outputDir: 'dist' } },
        deploy: {
          kind: 'ssh-static-web',
          serverId: 'srv-1',
          enableBackup: true,
          keepBackups: 5,
          verifyMd5: true,
          sshStaticWeb: {
            remoteDeployDir: '/data/nginx/html/admin',
            backupBaseDir: '/data/nginx/releases/admin',
            useSymlinkSwitch: true,
            reloadCommand: 'nginx -t && nginx -s reload',
            healthCheckUrl: 'http://127.0.0.1:8080/',
          },
        },
      },
    ];

    const edges = buildServiceDependencyGraph(services);
    assert.ok(edges.some((e) => e.fromServiceId === 'svc-sdk' && e.toServiceId === 'svc-biz' && e.reason === 'maven-pom'));
    assert.ok(edges.some((e) => e.fromServiceId === 'svc-uikit' && e.toServiceId === 'svc-web' && e.reason === 'package-json'));
    assert.ok(edges.some((e) => e.fromServiceId === 'svc-biz' && e.toServiceId === 'svc-web' && e.reason === 'manual'));

    // Direct change in platform-sdk + SQL file in biz-service -> propagates to admin-web in exact topo order
    const impact = await analyzeWorkspaceImpact({
      services,
      changedFilesByRepo: {
        [sdkDir]: ['src/main/java/com/example/Dto.java'],
        [bizDir]: ['src/main/resources/db/V3_seed.sql'],
      },
    });
    assert.equal(impact.hasCycle, false);
    const planNames = impact.releasePlan.map((p) => p.serviceName);
    assert.deepEqual(planNames, ['platform-sdk', 'biz-service', 'admin-web']);
    assert.equal(impact.releasePlan[0].action, 'local-install');
    assert.equal(impact.releasePlan[1].action, 'build-and-deploy');
    assert.equal(impact.releasePlan[2].action, 'build-and-deploy');
    assert.ok(impact.riskSignals.includes('sql_or_ddl_changed'));
    assert.ok(impact.riskSignals.includes('multi_service_impact'));
    assert.ok(impact.riskSignals.includes('shared_library_changed'));

    // Docs-only change should be marked skip-docs-only
    const docsImpact = await analyzeWorkspaceImpact({
      services,
      changedFilesByRepo: {
        [webDir]: ['README.md', 'docs/screenshot.png'],
      },
    });
    assert.equal(docsImpact.releasePlan.length, 1);
    assert.equal(docsImpact.releasePlan[0].action, 'skip-docs-only');
    assert.equal(docsImpact.impactedServices[0].needsDeploy, false);

    // Cycle detection test (A -> B -> A)
    const cyclicServices = [
      { ...services[1], id: 'cyc-a', name: 'cyc-a', manualDependsOn: ['cyc-b'] },
      { ...services[3], id: 'cyc-b', name: 'cyc-b', manualDependsOn: ['cyc-a'] },
    ];
    const cyclicImpact = await analyzeWorkspaceImpact({
      services: cyclicServices,
      changedFilesByRepo: { [bizDir]: ['src/Main.java'] },
    });
    assert.equal(cyclicImpact.hasCycle, true);
    assert.ok(cyclicImpact.riskSignals.includes('dependency_cycle'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Multi-Stack Dry-Run, Frontend TarGz Archive & ReleaseQueue Serialization
// ============================================================================
test('ReleaseEngine supports all 4 stack dry-runs, FrontendBuilder packs tar.gz, and ReleaseQueue serializes same target', async () => {
  const root = makeTempDir('engine');
  try {
    const feDir = path.join(root, 'vue-app');
    const distDir = path.join(feDir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(feDir, 'package.json'), JSON.stringify({ name: 'vue-app', scripts: { build: 'vite build' } }));
    fs.writeFileSync(path.join(feDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>Agenti</body></html>');

    const engine = new ReleaseEngine();
    const server = {
      id: 'srv-test',
      name: 'Test Server',
      host: '10.0.0.10',
      port: 22,
      username: 'deployer',
      authType: 'privateKey',
      privateKeyPath: '/nonexistent/key',
      timeoutSec: 20,
      remoteTempDir: '/tmp/agent-one-deploy',
    };

    const feService = {
      id: 'svc-fe',
      name: 'admin-web',
      enabled: true,
      stack: 'frontend',
      build: { stack: 'frontend', repoPath: feDir, node: { outputDir: 'dist' } },
      deploy: {
        kind: 'ssh-static-web',
        serverId: 'srv-test',
        enableBackup: true,
        keepBackups: 5,
        verifyMd5: true,
        sshStaticWeb: {
          remoteDeployDir: '/data/nginx/html/admin',
          backupBaseDir: '/data/nginx/releases/admin',
          useSymlinkSwitch: true,
          reloadCommand: 'nginx -t && nginx -s reload',
          healthCheckUrl: 'http://127.0.0.1:8080/',
        },
      },
    };
    const nodeService = {
      id: 'svc-node',
      name: 'bff-api',
      enabled: true,
      stack: 'node',
      build: { stack: 'node', repoPath: feDir },
      deploy: {
        kind: 'node-runtime',
        serverId: 'srv-test',
        enableBackup: true,
        keepBackups: 5,
        verifyMd5: true,
        nodeRuntime: {
          runtime: 'pm2',
          remoteAppDir: '/data/apps/bff-api',
          serviceOrContainerName: 'bff-api',
          restartCommand: 'pm2 reload bff-api',
          port: 3000,
        },
      },
    };
    const customService = {
      id: 'svc-custom',
      name: 'worker-bin',
      enabled: true,
      stack: 'custom',
      build: { stack: 'custom', repoPath: feDir, custom: { buildCommand: 'echo ok', artifactPath: 'dist' } },
      deploy: {
        kind: 'custom-script',
        serverId: 'srv-test',
        enableBackup: false,
        keepBackups: 3,
        verifyMd5: true,
        customScript: {
          remoteTempDir: '/tmp/custom',
          target: 'host',
          scriptContent: 'echo deploying {{ARTIFACT_NAME}}',
        },
      },
    };

    const [fePlan, nodePlan, customPlan] = await Promise.all([
      engine.dryRun(feService, server),
      engine.dryRun(nodeService, server),
      engine.dryRun(customService, server),
    ]);
    assert.equal(fePlan.ready, true);
    assert.equal(fePlan.targetKind, 'ssh-static-web');
    assert.ok(fePlan.steps.some((s) => s.includes('ln -sfn')));
    assert.equal(nodePlan.ready, true);
    assert.equal(nodePlan.targetKind, 'node-runtime');
    assert.equal(customPlan.ready, true);
    assert.equal(customPlan.targetKind, 'custom-script');

    // FrontendBuilder detects pnpm and archives dist/ with MD5
    const inspect = await engine.inspectService(feService);
    assert.equal(inspect.detectedPackageManager, 'pnpm');
    const feBuilder = engine.getBuilder('frontend');
    const artifact = await feBuilder.locateExistingArtifact(feService);
    assert.equal(artifact.kind, 'archive');
    assert.ok(artifact.fileName.endsWith('.tar.gz'));
    assert.ok(artifact.sizeBytes > 0);
    assert.equal(artifact.md5.length, 32);
    if (fs.existsSync(artifact.localPath)) fs.unlinkSync(artifact.localPath);

    // ReleaseQueue serializes same target lock while allowing distinct target in parallel
    const queue = new ReleaseQueue();
    const timeline = [];
    let queuedFired = false;

    const p1 = queue.enqueue('target-A', async () => {
      timeline.push('A1-start');
      await new Promise((r) => setTimeout(r, 80));
      timeline.push('A1-end');
      return 'A1';
    });
    const p2 = queue.enqueue(
      'target-A',
      async () => {
        timeline.push('A2-start');
        await new Promise((r) => setTimeout(r, 20));
        timeline.push('A2-end');
        return 'A2';
      },
      () => {
        queuedFired = true;
      },
    );
    const p3 = queue.enqueue('target-B', async () => {
      timeline.push('B1-start');
      await new Promise((r) => setTimeout(r, 20));
      timeline.push('B1-end');
      return 'B1';
    });

    const results = await Promise.all([p1, p2, p3]);
    assert.deepEqual(results, ['A1', 'A2', 'B1']);
    assert.equal(queuedFired, true);
    assert.ok(timeline.indexOf('A1-end') < timeline.indexOf('A2-start'), 'A2 must start strictly after A1 ends');
    assert.ok(timeline.indexOf('B1-start') < timeline.indexOf('A1-end'), 'B1 should run concurrently with A1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Safe Git Commit & Push (Explicit files[] only, blocks wildcards & traversal)
// ============================================================================
test('commitAndPushSelectedFiles commits only explicit files and rejects wildcards/traversal', async () => {
  const root = makeTempDir('git');
  const bareDir = path.join(root, 'remote.git');
  const workDir = path.join(root, 'work');
  const runGit = (args, cwd) =>
    new Promise((resolve, reject) => {
      const child = spawn('git', args, { cwd, windowsHide: true });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err || out))));
    });

  try {
    fs.mkdirSync(bareDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    await runGit(['init', '--bare'], bareDir);
    await runGit(['init', '-b', 'main'], workDir);
    await runGit(['config', 'user.email', 'ci@example.com'], workDir);
    await runGit(['config', 'user.name', 'Agenti CI'], workDir);
    await runGit(['remote', 'add', 'origin', bareDir], workDir);

    fs.writeFileSync(path.join(workDir, 'README.md'), '# init\n');
    await runGit(['add', 'README.md'], workDir);
    await runGit(['commit', '-m', 'chore: init'], workDir);
    await runGit(['push', '-u', 'origin', 'main'], workDir);

    // Reject wildcards and path traversal
    await assert.rejects(
      () => commitAndPushSelectedFiles({ repoPath: workDir, files: ['.'], message: 'bad' }),
      /禁止使用通配或危险参数/,
    );
    await assert.rejects(
      () => commitAndPushSelectedFiles({ repoPath: workDir, files: ['../outside.txt'], message: 'bad' }),
      /越界|非法/,
    );

    // Create two dirty files; commit ONLY fix.txt
    fs.writeFileSync(path.join(workDir, 'fix.txt'), 'bugfix\n');
    fs.writeFileSync(path.join(workDir, 'unrelated.txt'), 'do not commit\n');

    const res = await commitAndPushSelectedFiles({
      repoPath: workDir,
      files: ['fix.txt'],
      message: 'fix: sample issue',
      push: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.pushed, true);
    assert.deepEqual(res.committedFiles, ['fix.txt']);

    // Verify unrelated.txt is still untracked in working tree
    const status = await runGit(['status', '--porcelain'], workDir);
    assert.ok(status.includes('unrelated.txt'));
    assert.ok(!status.includes('fix.txt'));

    // Simulate another developer pushing to origin/main before our next commit+push
    const otherDir = path.join(root, 'other');
    await runGit(['clone', '-b', 'main', bareDir, otherDir], root);
    await runGit(['config', 'user.email', 'other@example.com'], otherDir);
    await runGit(['config', 'user.name', 'Other Dev'], otherDir);
    fs.writeFileSync(path.join(otherDir, 'other.txt'), 'from colleague\n');
    await runGit(['add', 'other.txt'], otherDir);
    await runGit(['commit', '-m', 'feat: colleague change'], otherDir);
    await runGit(['push', 'origin', 'main'], otherDir);

    // Local repo commits fix2.txt while behind origin/main -> must pull/rebase automatically before pushing
    fs.writeFileSync(path.join(workDir, 'fix2.txt'), 'second fix\n');
    const res2 = await commitAndPushSelectedFiles({
      repoPath: workDir,
      files: ['fix2.txt'],
      message: 'fix: second issue after remote update',
      push: true,
    });
    assert.equal(res2.pushed, true);
    assert.match(res2.summary, /先拉取合并远端 1 个新提交/);
    assert.equal(fs.existsSync(path.join(workDir, 'other.txt')), true);
    assert.equal(fs.existsSync(path.join(workDir, 'unrelated.txt')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. End-to-End Local MCP Server + agent-one-mcp.mjs stdio Bridge & Approval Token Lifecycle
// ============================================================================
function spawnMcpBridge(env, framing = 'ndjson') {
  const bridgePath = path.join(repoRoot, 'mcp-bridge', 'agent-one-mcp.mjs');
  const child = spawn(process.execPath, [bridgePath], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let buf = Buffer.alloc(0);
  const waiters = new Map();

  const handleParsed = (obj) => {
    if (obj && Object.prototype.hasOwnProperty.call(obj, 'id') && waiters.has(obj.id)) {
      const resolve = waiters.get(obj.id);
      waiters.delete(obj.id);
      resolve(obj);
    }
  };

  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length > 0) {
      if (framing === 'content-length') {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep < 0) break;
        const header = buf.subarray(0, sep).toString('ascii');
        const m = header.match(/Content-Length:\s*(\d+)/i);
        if (!m) break;
        const len = Number.parseInt(m[1], 10);
        if (buf.length < sep + 4 + len) break;
        const body = buf.subarray(sep + 4, sep + 4 + len).toString('utf8');
        buf = buf.subarray(sep + 4 + len);
        handleParsed(JSON.parse(body));
      } else {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) break;
        const line = buf.subarray(0, nl).toString('utf8').trim();
        buf = buf.subarray(nl + 1);
        if (line) handleParsed(JSON.parse(line));
      }
    }
  });

  let nextId = 1;
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`MCP stdio timeout waiting for ${method}`));
      }, 10_000);
      waiters.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
      if (framing === 'content-length') {
        child.stdin.write(`Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`);
      } else {
        child.stdin.write(`${payload}\n`);
      }
    });

  const close = () =>
    new Promise((resolve) => {
      child.once('close', () => resolve());
      child.stdin.end();
    });

  return { request, close };
}

test('End-to-end AgentiMcpServer + agent-one-mcp.mjs stdio bridge: auth, 27 tools, waiting_approval -> token -> single-use anti-replay & stopped refusal', async () => {
  const userDataDir = makeTempDir('mcp');
  const policyGate = new PolicyGateRuntime();
  let deployCallCount = 0;

  const mockTask = {
    id: 'task-e2e-1',
    issueKey: 'src1:1001',
    externalId: '1001',
    sourceId: 'src1',
    sourceName: 'Demo Tracker',
    sourceKind: 'zentao',
    issueTitle: 'Fix header alignment',
    issueUrl: 'http://tracker.local/bug/1001',
    agentId: 'agent-codex',
    agentName: 'Codex',
    agentKind: 'codex',
    primaryServiceId: 'svc-web',
    relatedServiceIds: [],
    repoPath: userDataDir,
    mode: 'current-branch-fix',
    autonomyLevel: 'approve-before-release',
    status: 'running',
    phase: 'investigating',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messages: [],
    deployments: [],
    deployRetries: 0,
  };

  const mockConfig = {
    sources: [
      {
        id: 'src1',
        name: 'Demo Tracker',
        kind: 'zentao',
        enabled: true,
        password: 'SUPER_SECRET_PASSWORD',
      },
    ],
    agents: [],
    defaultAgentId: 'agent-codex',
    servers: [
      {
        id: 'srv1',
        name: 'Staging',
        host: '10.0.0.99',
        port: 22,
        username: 'ops',
        authType: 'password',
        password: 'SSH_SECRET_PASSWORD',
        timeoutSec: 20,
        remoteTempDir: '/tmp/agenti',
      },
    ],
    services: [
      {
        id: 'svc-web',
        name: 'admin-web',
        enabled: true,
        stack: 'frontend',
        build: { stack: 'frontend', repoPath: userDataDir, node: { outputDir: 'dist' } },
        deploy: {
          kind: 'ssh-static-web',
          serverId: 'srv1',
          enableBackup: true,
          keepBackups: 5,
          verifyMd5: true,
          sshStaticWeb: {
            remoteDeployDir: '/var/www/admin',
            backupBaseDir: '/var/www/admin.releases',
            useSymlinkSwitch: true,
          },
        },
      },
      {
        id: 'svc-other',
        name: 'other-api',
        enabled: true,
        stack: 'node',
        build: { stack: 'node', repoPath: userDataDir },
      },
    ],
    rules: [],
    environments: [],
    policy: {
      allowAutonomousExecution: true,
      defaultAutonomyLevel: 'approve-before-release',
      gates: { ...DEFAULT_SAFETY_GATES },
    },
    monitor: { enabled: false, pollIntervalMinutes: 5, notifyOnAdded: true, notifyOnStatusChange: true },
    webhook: { enabled: false, port: 19886 },
    mcp: { enabled: true, preferredPort: 0, autoSyncBridge: false },
    toast: { durationSeconds: 60, playSound: true, notifyOnTaskFinished: true, notifyOnApprovalRequired: true },
    dispatch: {
      defaultRepoPath: userDataDir,
      extraRepoPaths: [],
      defaultMode: 'current-branch-fix',
      maxConcurrent: 2,
      defaultWorktreeBase: 'HEAD',
      defaultPromptTemplate: FULL_AUTO_MCP_TEMPLATE,
      promptTemplates: createDefaultPromptTemplates(),
      defaultPromptTemplateId: DEFAULT_PROMPT_TEMPLATE_ID,
    },
    app: { theme: 'system', openAtLogin: false, minimizeToTray: true },
  };

  const engine = new ReleaseEngine();
  const mcpServer = new AgentiMcpServer(
    {
      getConfig: () => mockConfig,
      getWorkflowPrefs: () => ({
        savedContacts: [],
        recentBySource: {},
        lastBuildBySource: {},
        defaultResolveAssigneeBySource: {},
        defaultAssignAssigneeBySource: {},
        roleAssigneesBySource: {},
        preferWebResolveBySource: {},
      }),
      getTask: (id) => (id === mockTask.id ? mockTask : undefined),
      updateTaskImpact: (_id, imp) => {
        mockTask.impact = imp;
      },
      markTaskWaitingApproval: () => {
        mockTask.status = 'waiting_approval';
        mockTask.phase = 'waiting_approval';
      },
      incrementTaskDeployRetries: () => ++mockTask.deployRetries,
      listIssues: () => [],
      resolveIssueByRef: () => ({ error: 'not found' }),
      getIssueDetail: async () => {
        throw new Error('not needed');
      },
      getIssueWorkflowMeta: async () => {
        throw new Error('not needed');
      },
      parkIssue: async () => ({ ok: true, message: 'ok' }),
      handoffIssue: async () => ({ ok: true, message: 'ok' }),
      gitPreflight: async (dir) => ({
        isGitRepo: false,
        workDir: dir,
        dirtyCount: 0,
        unpushedCount: 0,
        hasUpstream: false,
        summary: 'non-git',
      }),
      inspectService: (svc) => engine.inspectService(svc),
      dryRunDeploy: (svc) => engine.dryRun(svc, mockConfig.servers[0]),
      runDeploy: async ({ service }) => {
        deployCallCount += 1;
        return {
          ok: true,
          serviceId: service.id,
          serviceName: service.name,
          action: 'deploy',
          summary: `deployed ${service.name}`,
          steps: [],
        };
      },
      checkServiceStatus: async (svc) => ({
        serviceId: svc.id,
        serviceName: svc.name,
        stack: svc.stack,
        status: 'running',
        summary: 'ok',
        checkedAt: new Date().toISOString(),
      }),
      fetchServiceLogs: async () => 'log line 1',
      listServiceBackups: async () => [],
      rollbackService: async ({ service }) => ({
        ok: true,
        serviceId: service.id,
        serviceName: service.name,
        action: 'rollback',
        summary: 'rolled back',
        steps: [],
      }),
      isServiceBusy: () => false,
    },
    policyGate,
  );

  try {
    const meta = await mcpServer.start({ userDataDir });
    const runtimeFile = mcpServer.getRuntimeFilePath();
    assert.ok(fs.existsSync(runtimeFile));

    // HTTP Security checks: unauthenticated -> 401; browser Origin -> 403
    const unauth = await fetch(meta.url, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    const corsBlock = await fetch(meta.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${meta.token}`,
        Origin: 'https://malicious.example',
      },
      body: '{}',
    });
    assert.equal(corsBlock.status, 403);

    // Real stdio bridge session (newline-delimited JSON-RPC)
    const client = spawnMcpBridge({
      AGENTI_MCP_RUNTIME_FILE: runtimeFile,
      AGENTI_TASK_ID: mockTask.id,
    });

    const initResp = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(initResp.result.serverInfo.name, 'agent-one');

    const listResp = await client.request('tools/list');
    assert.equal(listResp.result.tools.length, 27);
    assert.equal(AGENTI_MCP_TOOLS.length, 27);

    // Context read must never leak secrets
    const ctxResp = await client.request('tools/call', { name: 'agent_get_context', arguments: {} });
    const ctxText = ctxResp.result.content[0].text;
    assert.ok(!ctxText.includes('SUPER_SECRET_PASSWORD'));
    assert.ok(!ctxText.includes('SSH_SECRET_PASSWORD'));
    assert.equal(ctxResp.result.structuredContent.boundTask.id, mockTask.id);

    // Read-only dry run works without approval
    const dryResp = await client.request('tools/call', {
      name: 'deploy_dry_run',
      arguments: { service: 'admin-web' },
    });
    assert.equal(dryResp.result.structuredContent.plan.ready, true);

    // Gated deploy_run under approve-before-release returns waiting_approval
    const blockedDeploy = await client.request('tools/call', {
      name: 'deploy_run',
      arguments: { service: 'admin-web' },
    });
    const blockedData = blockedDeploy.result.structuredContent;
    assert.equal(blockedData.status, 'waiting_approval');
    assert.ok(blockedData.approvalId);
    assert.equal(deployCallCount, 0);
    assert.equal(mockTask.phase, 'waiting_approval');

    // User approves -> mints one-time scoped approvalToken
    const approved = policyGate.approve(blockedData.approvalId, 'LGTM, deploy now');
    assert.equal(approved.ok, true);
    assert.ok(approved.token);

    // Token bound to admin-web MUST be rejected for another service (other-api)
    const wrongTarget = await client.request('tools/call', {
      name: 'deploy_run',
      arguments: { service: 'other-api', approvalToken: approved.token },
    });
    assert.equal(wrongTarget.result.isError, true);
    assert.equal(deployCallCount, 0);

    // Exact target with valid approvalToken SUCCEEDS once
    const allowedDeploy = await client.request('tools/call', {
      name: 'deploy_run',
      arguments: { service: 'admin-web', approvalToken: approved.token },
    });
    assert.equal(allowedDeploy.result.structuredContent.ok, true);
    assert.equal(deployCallCount, 1);

    // Replaying the consumed one-time token MUST be rejected
    const replayDeploy = await client.request('tools/call', {
      name: 'deploy_run',
      arguments: { service: 'admin-web', approvalToken: approved.token },
    });
    assert.equal(replayDeploy.result.isError, true);
    assert.equal(deployCallCount, 1);

    await client.close();

    // Verify Content-Length framing mode works seamlessly too
    const clClient = spawnMcpBridge(
      { AGENTI_MCP_RUNTIME_FILE: runtimeFile, AGENTI_TASK_ID: mockTask.id },
      'content-length',
    );
    const clPing = await clClient.request('ping');
    assert.deepEqual(clPing.result, {});
    await clClient.close();

    // Stopping server removes mcp-runtime.json and bridge refuses calls cleanly
    await mcpServer.stop();
    assert.equal(fs.existsSync(runtimeFile), false);

    const stoppedClient = spawnMcpBridge({ AGENTI_MCP_RUNTIME_FILE: runtimeFile });
    const stoppedResp = await stoppedClient.request('tools/list');
    assert.equal(stoppedResp.error.code, -32001);
    assert.match(stoppedResp.error.message, /Agent One 未运行/);
    await stoppedClient.close();
  } finally {
    await mcpServer.stop().catch(() => undefined);
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. Code Review Regression Suite:
//    - Shared-library + single service approvalToken kind consistency
//    - Decision approval resume without write-tool token mismatch
//    - Worktree repoPathOverrides + fallbackBaseRef impact detection
//    - External daemon (T3 Code) taskId binding, workspace repo sandbox, retry only on failure & auto-rollback
// ============================================================================
test('Review regressions: shared-library token kind match, decision resume, worktree impact override, and T3/external MCP safeguards', async () => {
  const promptRuntimeMod = await import('../dist-electron/main/agent-runtime/prompt.js');
  const { buildApprovalResumeMessage, buildHandoffViaAgentPrompt } =
    promptRuntimeMod.default || promptRuntimeMod;

  // 7.1 Shared-library + 1 deployable service: checkWriteGate MUST accept the minted multi-service-deploy token
  const gate = new PolicyGateRuntime();
  const sharedLibImpact = {
    riskSignals: ['shared_library_changed'],
    impactedServices: [
      { serviceId: 'lib', serviceName: 'platform-sdk', stack: 'maven', repoPath: '/r1', directChangedFiles: ['A.java'], reason: 'direct-change', needsBuild: true, needsDeploy: false },
      { serviceId: 'biz', serviceName: 'biz-service', stack: 'maven', repoPath: '/r2', directChangedFiles: [], reason: 'transitive-dependency', needsBuild: true, needsDeploy: true },
    ],
    hasCycle: false,
  };
  const firstGate = gate.checkWriteGate({
    taskId: 'task-lib-1',
    tool: 'deploy_run',
    globalAllowAutonomous: true,
    autonomyLevel: 'full-auto',
    gates: { ...DEFAULT_SAFETY_GATES, multiServiceMode: 'require-approval' },
    impact: sharedLibImpact,
    targetPayloadForDigest: { serviceId: 'biz', skipBuild: false, installLocally: false },
    approvalTitle: 'Deploy biz-service',
    approvalPreview: { services: ['biz-service'] },
  });
  assert.equal(firstGate.evaluation.decision, 'require_approval');
  assert.equal(firstGate.approval.kind, 'multi-service-deploy');

  const approvedLib = gate.approve(firstGate.approval.id, 'Approved');
  assert.equal(approvedLib.ok, true);
  assert.ok(approvedLib.token);

  const resumedGate = gate.checkWriteGate({
    taskId: 'task-lib-1',
    tool: 'deploy_run',
    globalAllowAutonomous: true,
    autonomyLevel: 'full-auto',
    gates: { ...DEFAULT_SAFETY_GATES, multiServiceMode: 'require-approval' },
    approvalToken: approvedLib.token,
    impact: sharedLibImpact,
    targetPayloadForDigest: { serviceId: 'biz', skipBuild: false, installLocally: false },
    approvalTitle: 'Deploy biz-service',
    approvalPreview: { services: ['biz-service'] },
  });
  assert.equal(resumedGate.evaluation.decision, 'allow');

  // 7.2 Decision approval (from agent_request_approval) does not mint misleading write-tool token
  const decisionApr = gate.createApprovalRequest({
    taskId: 'task-lib-1',
    kind: 'decision',
    title: 'Confirm product behavior',
    reason: 'Ambiguous field validation rule',
    targetDigest: 'dec-1',
    preview: {},
  });
  const approvedDec = gate.approve(decisionApr.id, 'Keep backward compatible');
  assert.equal(approvedDec.ok, true);
  assert.equal(approvedDec.token, undefined);

  const resumeMsg = buildApprovalResumeMessage({
    approvalId: decisionApr.id,
    approvalKind: 'decision',
    approved: true,
    actionTitle: decisionApr.title,
    userNote: 'Keep backward compatible',
  });
  assert.match(resumeMsg, /确认同意/);
  assert.match(resumeMsg, /Keep backward compatible/);
  assert.doesNotMatch(resumeMsg, /agt_apr_/);

  const handoffPrompt = buildHandoffViaAgentPrompt({
    taskId: 'task-lib-1',
    issue: {
      key: 'src1:1088',
      externalId: '1088',
      title: 'Export Excel NPE',
      sourceName: 'Tracker',
      sourceKind: 'zentao',
    },
    req: { issueKey: 'src1:1088', action: 'resolve', consumed: 0.5 },
  });
  assert.match(handoffPrompt, /issue_resolve/);
  assert.match(handoffPrompt, /task-lib-1/);

  // 7.3 Real Git Worktree + committed branch: analyzeWorkspaceImpact detects changes via repoPathOverrides + fallbackBaseRef
  const wtRoot = makeTempDir('wt-impact');
  const mainRepo = path.join(wtRoot, 'main-repo');
  const wtBranchDir = path.join(wtRoot, '.agent-one-worktrees', 'main-repo-fix-1088');
  const runGit = (args, cwd) =>
    new Promise((resolve, reject) => {
      const child = spawn('git', args, { cwd, windowsHide: true });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err || out))));
    });

  try {
    fs.mkdirSync(mainRepo, { recursive: true });
    await runGit(['init', '-b', 'main'], mainRepo);
    await runGit(['config', 'user.email', 'ci@example.com'], mainRepo);
    await runGit(['config', 'user.name', 'Agenti CI'], mainRepo);
    fs.writeFileSync(path.join(mainRepo, 'package.json'), JSON.stringify({ name: 'portal-web', version: '1.0.0' }));
    fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, 'src', 'App.tsx'), 'export const v = 1;\n');
    await runGit(['add', '.'], mainRepo);
    await runGit(['commit', '-m', 'init'], mainRepo);

    // Create worktree branch, commit change inside worktree (mainRepo remains untouched & worktree becomes clean!)
    await runGit(['worktree', 'add', '-b', 'fix/issue-1088', wtBranchDir, 'main'], mainRepo);
    fs.writeFileSync(path.join(wtBranchDir, 'src', 'App.tsx'), 'export const v = 2;\n');
    await runGit(['add', 'src/App.tsx'], wtBranchDir);
    await runGit(['commit', '-m', 'fix: update v'], wtBranchDir);

    const wtImpact = await analyzeWorkspaceImpact({
      services: [
        {
          id: 'svc-portal',
          name: 'portal-web',
          enabled: true,
          stack: 'frontend',
          build: { stack: 'frontend', repoPath: mainRepo },
          deploy: {
            kind: 'ssh-static-web',
            serverId: 'srv1',
            enableBackup: true,
            keepBackups: 3,
            verifyMd5: true,
            sshStaticWeb: { remoteDeployDir: '/var/www/portal', backupBaseDir: '/var/www/portal.rel' },
          },
        },
      ],
      repoPathOverrides: { [mainRepo]: wtBranchDir },
      fallbackBaseRef: 'main',
      isUnmergedWorktree: true,
    });
    assert.equal(wtImpact.impactedServices.length, 1);
    assert.equal(wtImpact.impactedServices[0].serviceName, 'portal-web');
    assert.deepEqual(wtImpact.impactedServices[0].directChangedFiles, ['src/App.tsx']);

    // 7.4 External MCP client (no AGENTI_TASK_ID env): explicit/inferred task binding, repo sandbox, retry only on failure & auto-rollback
    const mcpDir = makeTempDir('mcp-ext');
    const outsideDir = makeTempDir('outside-unregistered');
    let rollbackCount = 0;
    let shouldFailDeploy = false;

    const extTask = {
      id: 'task-t3-ext',
      issueKey: 'src1:2002',
      externalId: '2002',
      sourceId: 'src1',
      sourceName: 'Tracker',
      sourceKind: 'zentao',
      issueTitle: 'T3 external MCP test',
      issueUrl: '',
      agentId: 'agent-t3',
      agentName: 'T3 Code',
      agentKind: 't3',
      repoPath: mainRepo,
      workDir: wtBranchDir,
      mode: 'current-branch-fix',
      autonomyLevel: 'full-auto',
      status: 'running',
      phase: 'investigating',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [],
      deployments: [],
      deployRetries: 0,
    };

    const extGate = new PolicyGateRuntime();
    const extServer = new AgentiMcpServer(
      {
        getConfig: () => ({
          sources: [],
          agents: [],
          defaultAgentId: 'agent-t3',
          servers: [],
          services: [
            { id: 'svc-a', name: 'svc-a', enabled: true, stack: 'node', build: { stack: 'node', repoPath: mainRepo }, deploy: { kind: 'node-runtime', serverId: 's1', enableBackup: true, keepBackups: 3, verifyMd5: true, nodeRuntime: { runtime: 'pm2', remoteAppDir: '/app/a', serviceOrContainerName: 'a', restartCommand: 'pm2 reload a' } } },
            { id: 'svc-b', name: 'svc-b', enabled: true, stack: 'node', build: { stack: 'node', repoPath: mainRepo }, deploy: { kind: 'node-runtime', serverId: 's1', enableBackup: true, keepBackups: 3, verifyMd5: true, nodeRuntime: { runtime: 'pm2', remoteAppDir: '/app/b', serviceOrContainerName: 'b', restartCommand: 'pm2 reload b' } } },
            { id: 'svc-c', name: 'svc-c', enabled: true, stack: 'node', build: { stack: 'node', repoPath: mainRepo }, deploy: { kind: 'node-runtime', serverId: 's1', enableBackup: true, keepBackups: 3, verifyMd5: true, nodeRuntime: { runtime: 'pm2', remoteAppDir: '/app/c', serviceOrContainerName: 'c', restartCommand: 'pm2 reload c' } } },
          ],
          rules: [],
          environments: [],
          policy: {
            allowAutonomousExecution: true,
            defaultAutonomyLevel: 'full-auto',
            gates: { ...DEFAULT_SAFETY_GATES, onDeployFailure: 'auto-rollback', maxDeployRetriesPerTask: 1 },
          },
          monitor: { enabled: false, pollIntervalMinutes: 5, notifyOnAdded: true, notifyOnStatusChange: true },
          webhook: { enabled: false, port: 19886 },
          mcp: { enabled: true, preferredPort: 0, autoSyncBridge: false },
          toast: { durationSeconds: 60, playSound: false, notifyOnTaskFinished: false, notifyOnApprovalRequired: false },
          dispatch: {
            defaultRepoPath: mainRepo,
            extraRepoPaths: [],
            defaultMode: 'current-branch-fix',
            maxConcurrent: 2,
            defaultWorktreeBase: 'HEAD',
            defaultPromptTemplate: FULL_AUTO_MCP_TEMPLATE,
            promptTemplates: createDefaultPromptTemplates(),
            defaultPromptTemplateId: DEFAULT_PROMPT_TEMPLATE_ID,
          },
          app: { theme: 'system', openAtLogin: false, minimizeToTray: true },
        }),
        getWorkflowPrefs: () => ({
          savedContacts: [],
          recentBySource: {},
          lastBuildBySource: {},
          defaultResolveAssigneeBySource: {},
          defaultAssignAssigneeBySource: {},
          roleAssigneesBySource: {},
          preferWebResolveBySource: {},
        }),
        getTask: (id) => (id === extTask.id ? extTask : undefined),
        findActiveTaskForContext: () => extTask,
        updateTaskImpact: (_id, imp) => {
          extTask.impact = imp;
        },
        markTaskWaitingApproval: () => {
          extTask.status = 'waiting_approval';
          extTask.phase = 'waiting_approval';
        },
        incrementTaskDeployRetries: () => ++extTask.deployRetries,
        listIssues: () => [],
        resolveIssueByRef: () => ({ error: 'none' }),
        getIssueDetail: async () => { throw new Error('none'); },
        getIssueWorkflowMeta: async () => { throw new Error('none'); },
        parkIssue: async () => ({ ok: true, message: 'ok' }),
        handoffIssue: async () => ({ ok: true, message: 'ok' }),
        gitPreflight: async (d) => ({ isGitRepo: true, workDir: d, dirtyCount: 0, unpushedCount: 0, hasUpstream: true, summary: 'ok' }),
        inspectService: async () => { throw new Error('none'); },
        dryRunDeploy: async () => { throw new Error('none'); },
        runDeploy: async ({ service, taskId }) => {
          assert.equal(taskId, extTask.id);
          if (shouldFailDeploy) {
            return {
              ok: false,
              serviceId: service.id,
              serviceName: service.name,
              action: 'deploy',
              failedStep: 'health_check',
              summary: 'HTTP 502 health check failed',
              steps: [],
            };
          }
          return {
            ok: true,
            serviceId: service.id,
            serviceName: service.name,
            action: 'deploy',
            summary: 'ok',
            steps: [],
          };
        },
        checkServiceStatus: async () => { throw new Error('none'); },
        fetchServiceLogs: async () => '',
        listServiceBackups: async () => [],
        rollbackService: async ({ service }) => {
          rollbackCount += 1;
          return {
            ok: true,
            serviceId: service.id,
            serviceName: service.name,
            action: 'rollback',
            summary: 'auto rolled back',
            steps: [],
          };
        },
        isServiceBusy: () => false,
      },
      extGate,
    );

    try {
      await extServer.start({ userDataDir: mcpDir });
      // Spawn bridge WITHOUT AGENTI_TASK_ID (simulating T3 Code daemon)
      const t3Client = spawnMcpBridge({
        AGENTI_MCP_RUNTIME_FILE: extServer.getRuntimeFilePath(),
      });

      // Unregistered outside repoPath must be rejected by sandbox check
      const badRepoResp = await t3Client.request('tools/call', {
        name: 'workspace_commit_push',
        arguments: { repoPath: outsideDir, files: ['a.txt'], message: 'hack' },
      });
      assert.equal(badRepoResp.result.isError, true);
      assert.match(badRepoResp.result.structuredContent.error, /未在 Agent One 注册/);

      // 3 consecutive successful deploys must NOT increment deployRetries (stays 0, never trips maxDeployRetriesPerTask=1)
      for (const svcName of ['svc-a', 'svc-b', 'svc-c']) {
        const okResp = await t3Client.request('tools/call', {
          name: 'deploy_run',
          arguments: { service: svcName },
        });
        assert.equal(okResp.result.structuredContent.ok, true);
      }
      assert.equal(extTask.deployRetries, 0);

      // Failed deploy increments deployRetries AND triggers deterministic auto-rollback
      shouldFailDeploy = true;
      const failResp = await t3Client.request('tools/call', {
        name: 'deploy_run',
        arguments: { service: 'svc-c', taskId: extTask.id },
      });
      assert.equal(failResp.result.isError, true);
      assert.equal(failResp.result.structuredContent.failurePolicy, 'auto-rollback');
      assert.equal(failResp.result.structuredContent.autoRollback.ok, true);
      assert.equal(extTask.deployRetries, 1);
      assert.equal(rollbackCount, 1);

      await t3Client.close();
    } finally {
      await extServer.stop().catch(() => undefined);
      fs.rmSync(mcpDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(wtRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// 8. Conversational Agent Auto-Discovery & Freeform Prompt Memory Injection
// ============================================================================
test('discoverWorkspaceServices auto-detects Maven modules, Frontend, and Node apps and buildFreeformAgentPrompt injects memory', () => {
  const ws = makeTempDir('scanner');
  try {
    // 1. Multi-module Maven repo (1 library + 1 server)
    const mavenDir = path.join(ws, 'order-platform');
    fs.mkdirSync(path.join(mavenDir, 'order-api'), { recursive: true });
    fs.mkdirSync(path.join(mavenDir, 'order-server'), { recursive: true });
    fs.writeFileSync(
      path.join(mavenDir, 'pom.xml'),
      `<project><artifactId>order-parent</artifactId><packaging>pom</packaging><modules><module>order-api</module><module>order-server</module></modules></project>`,
    );
    fs.writeFileSync(
      path.join(mavenDir, 'order-api', 'pom.xml'),
      `<project><parent><artifactId>order-parent</artifactId></parent><artifactId>order-api</artifactId></project>`,
    );
    fs.writeFileSync(
      path.join(mavenDir, 'order-server', 'pom.xml'),
      `<project><parent><artifactId>order-parent</artifactId></parent><artifactId>order-server</artifactId><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>`,
    );

    // 2. Vue + Vite Frontend repo with pnpm-lock.yaml
    const webDir = path.join(ws, 'admin-console');
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    fs.writeFileSync(
      path.join(webDir, 'package.json'),
      JSON.stringify({
        name: '@demo/admin-console',
        scripts: { build: 'vite build' },
        dependencies: { vue: '^3.4.0' },
        devDependencies: { vite: '^5.0.0' },
      }),
    );

    // 3. Node.js API service
    const nodeDir = path.join(ws, 'webhook-gateway');
    fs.mkdirSync(nodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(nodeDir, 'package.json'),
      JSON.stringify({
        name: 'webhook-gateway',
        scripts: { start: 'node index.js', build: 'tsc' },
        dependencies: { express: '^4.19.0' },
      }),
    );

    const discovered = discoverWorkspaceServices(ws);
    assert.equal(discovered.length, 4);

    const apiMod = discovered.find((d) => d.name === 'order-api');
    const srvMod = discovered.find((d) => d.name === 'order-server');
    const feMod = discovered.find((d) => d.name === 'admin-console');
    const nodeMod = discovered.find((d) => d.name === 'webhook-gateway');

    assert.ok(apiMod && apiMod.stack === 'maven' && apiMod.libraryOnly === true);
    assert.ok(srvMod && srvMod.stack === 'maven' && srvMod.libraryOnly === false);
    assert.ok(feMod && feMod.stack === 'frontend' && feMod.packageManager === 'pnpm' && feMod.outputDir === 'dist');
    assert.ok(nodeMod && nodeMod.stack === 'node' && nodeMod.libraryOnly === false);

    // Server-scoped matching: matches by jarName stem and rejects unrelated modules
    const serverServices = [
      {
        id: 'svc-srv-order',
        name: 'order',
        enabled: true,
        stack: 'maven',
        build: { stack: 'maven', repoPath: '' },
        deploy: {
          kind: 'docker-start-sh',
          serverId: 'srv-1',
          enableBackup: true,
          keepBackups: 3,
          verifyMd5: true,
          dockerStartSh: {
            containerName: 'app',
            startShPath: '/data/start.sh',
            baseDir: '/data',
            jarDir: '/data/jars',
            logDir: '/data/logs',
            serviceName: 'order',
            jarName: 'order-server.jar',
            port: 8080,
            preCheck: true,
            startupKeyword: 'Started',
            startupTimeoutSec: 60,
          },
        },
      },
    ];
    assert.equal(matchCandidateToServerService(srvMod, serverServices)?.id, 'svc-srv-order');
    assert.equal(matchCandidateToServerService(apiMod, serverServices), null);
    assert.equal(matchCandidateToServerService(feMod, serverServices), null);

    const assets = discovered.map(candidateToServiceAsset);
    const promptText = buildFreeformAgentPrompt({
      taskId: 'task-chat-1',
      userPrompt: '排查登录超时问题并给出修复方案',
      mode: 'worktree-fix',
      autonomyLevel: 'approve-before-release',
      gates: DEFAULT_SAFETY_GATES,
      services: assets,
      agentMemory: '前端问题默认转给前端负责人，涉及 SQL 变更必须先停下来问我。',
    });

    assert.match(promptText, /task-chat-1/);
    assert.match(promptText, /order-server/);
    assert.match(promptText, /admin-console/);
    assert.match(promptText, /Agent 记忆与团队习惯/);
    assert.match(promptText, /前端问题默认转给前端负责人/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ============================================================================
// 9. Autonomous Agent A / B / C / D Capabilities
// ============================================================================
test('Proactive autonomy engines: A(triage), B(log highlight), C(memory extraction), D(MCP verify)', () => {
  const baseCfg = {
    sources: [],
    agents: [
      { id: 'agent-claude', name: 'Claude Code', kind: 'claude', enabled: true, cliPath: '' },
      { id: 'agent-custom', name: 'Custom CLI', kind: 'custom', enabled: true, cliPath: '' },
    ],
    defaultAgentId: 'agent-claude',
    servers: [],
    services: [
      {
        id: 'svc-order',
        name: 'order-service',
        displayName: '订单服务',
        enabled: true,
        stack: 'maven',
        build: { stack: 'maven', repoPath: '/repos/order-service' },
        matchKeywords: ['订单', '支付'],
      },
    ],
    rules: [],
    environments: [],
    agentMemory: '- 已有旧习惯：前端转给测试',
    autonomy: {
      autoTriageNewIssues: true,
      autoWatchServices: true,
      serviceWatchIntervalMinutes: 5,
      autoExtractMemory: true,
      autoVerifyMcpOnDispatch: true,
    },
    policy: {
      allowAutonomousExecution: true,
      defaultAutonomyLevel: 'approve-before-release',
      gates: { ...DEFAULT_SAFETY_GATES },
    },
    monitor: { enabled: true, pollIntervalMinutes: 5, notifyOnAdded: true, notifyOnStatusChange: true },
    webhook: { enabled: false, port: 19886 },
    mcp: { enabled: true, preferredPort: 0, autoSyncBridge: true },
    toast: { durationSeconds: 30, playSound: true, notifyOnTaskFinished: true, notifyOnApprovalRequired: true },
    dispatch: {
      defaultRepoPath: '/repos/fallback',
      extraRepoPaths: [],
      defaultMode: 'worktree-fix',
      maxConcurrent: 2,
      defaultWorktreeBase: 'HEAD',
      defaultPromptTemplate: FULL_AUTO_MCP_TEMPLATE,
      promptTemplates: createDefaultPromptTemplates(),
      defaultPromptTemplateId: DEFAULT_PROMPT_TEMPLATE_ID,
    },
    app: { theme: 'system', openAtLogin: false, minimizeToTray: true },
  };

  // A1: High-confidence match on order-service -> dispatches with worktree-fix & approve-before-release
  const clearIssue = {
    key: 'z:1',
    externalId: '101',
    sourceId: 's1',
    sourceName: 'Zentao',
    sourceKind: 'zentao',
    projectName: 'Core',
    title: '订单支付超时后未自动释放库存',
    status: 'active',
    priority: '1',
    assignee: 'dev',
    openedDate: '2026-12-30',
    webUrl: '',
  };
  const d1 = triageIncomingIssue(clearIssue, baseCfg);
  assert.equal(d1.shouldDispatch, true);
  assert.equal(d1.matchedService?.id, 'svc-order');
  assert.equal(d1.workMode, 'worktree-fix');
  assert.equal(d1.autonomyLevel, 'approve-before-release');

  // A2: Ambiguous / product-confirmation issue -> safely downgraded to analyze-only
  const vagueIssue = { ...clearIssue, key: 'z:2', externalId: '102', title: '订单模块需求确认和原型讨论' };
  const d2 = triageIncomingIssue(vagueIssue, baseCfg);
  assert.equal(d2.shouldDispatch, true);
  assert.equal(d2.workMode, 'analyze-only');
  assert.equal(d2.autonomyLevel, 'analyze-only');

  // A3: Unmatched issue -> falls back to defaultRepoPath with safe analyze-only initial triage
  const otherIssue = { ...clearIssue, key: 'z:3', externalId: '103', title: '报表导出样式略微偏移' };
  const d3 = triageIncomingIssue(otherIssue, baseCfg);
  assert.equal(d3.shouldDispatch, true);
  assert.equal(d3.repoPath, '/repos/fallback');
  assert.equal(d3.workMode, 'analyze-only');

  // B: Diagnostic error highlight extraction from remote logs
  const sampleLog = [
    '2026-12-30 10:00:01 INFO Starting Application',
    '2026-12-30 10:00:03 ERROR Failed to start bean',
    'Caused by: java.net.BindException: Address already in use',
    '2026-12-30 10:00:04 INFO Shutdown complete',
  ].join('\n');
  const highlight = extractErrorHighlightFromLogs(sampleLog);
  assert.match(highlight, /BindException/);

  // C: Memory extraction + deduplication + append
  const cands = extractMemoryCandidatesFromText(
    '记住：以后前端样式问题都转给前端负责人；不要自动提交数据库迁移脚本。',
    {
      source: 'user_message',
      existingMemory: baseCfg.agentMemory,
    },
  );
  assert.ok(cands.length >= 1);
  assert.match(cands[0].rule, /前端/);
  const updatedMem = appendRuleToAgentMemory(baseCfg.agentMemory, cands[0].rule);
  assert.match(updatedMem, /前端样式问题/);
  // Re-appending duplicate is a no-op
  assert.equal(appendRuleToAgentMemory(updatedMem, cands[0].rule), updatedMem);

  // D: Pre-dispatch MCP verification for Claude (auto-injected) vs Custom
  const claudeCheck = verifyOrAutoRegisterAgentMcp({
    agent: baseCfg.agents[0],
    bridgeScriptPath: '/mock/agent-one-mcp.mjs',
    mcpServerListening: true,
  });
  assert.equal(claudeCheck.registered, true);
  assert.equal(claudeCheck.mcpServerListening, true);

  const customCheck = verifyOrAutoRegisterAgentMcp({
    agent: baseCfg.agents[1],
    bridgeScriptPath: '/mock/agent-one-mcp.mjs',
    mcpServerListening: true,
  });
  assert.equal(customCheck.registered, false);
});

const { buildMergedIssueTimeline, summarizeIssueTimeline } = timelineMod.default || timelineMod;

// ============================================================================
// 11. Per-Bug Processing Timeline Merge, Dedup & Summary
// ============================================================================
test('buildMergedIssueTimeline merges persisted events with legacy tasks/deploys/approvals without duplicates', () => {
  const issueKey = 'src1:10086';
  const snap = {
    issueEvents: {
      [issueKey]: [
        {
          id: 'ev-commit',
          issueKey,
          kind: 'commit_push',
          status: 'success',
          title: '已提交并推送代码（2 个文件）',
          summary: 'fix: repair export bug',
          taskId: 't1',
          createdAt: '2026-12-30T08:05:00.000Z',
          meta: { branch: 'main', commitHash: 'abcdef123456', pushed: true, files: ['a.ts', 'b.ts'] },
        },
        {
          id: 'ev-deploy',
          issueKey,
          kind: 'deploy',
          status: 'success',
          title: '发布测试版本：api',
          summary: 'deployed ok',
          taskId: 't1',
          createdAt: '2026-12-30T08:10:00.000Z',
          meta: { serviceName: 'api', backupName: 'api-bak-1' },
        },
        {
          id: 'ev-resolve',
          issueKey,
          kind: 'resolve',
          status: 'success',
          title: '已标记修复 → QA',
          summary: '已发布测试环境，请复测',
          taskId: 't1',
          createdAt: '2026-12-30T08:15:00.000Z',
          meta: { assignedTo: 'QA', resolution: 'fixed', resolvedBuild: 'trunk', consumed: 0.5 },
        },
      ],
    },
    tasks: [
      {
        id: 't1',
        issueKey,
        agentName: 'T3 Code',
        mode: 'worktree-fix',
        autonomyLevel: 'full-auto',
        status: 'completed',
        createdAt: '2026-12-30T08:00:00.000Z',
        updatedAt: '2026-12-30T08:16:00.000Z',
        deployments: [
          {
            id: 'dep1',
            taskId: 't1',
            serviceId: 's1',
            serviceName: 'api',
            stack: 'maven',
            action: 'deploy',
            status: 'success',
            steps: [],
            startedAt: '2026-12-30T08:09:00.000Z',
            finishedAt: '2026-12-30T08:10:00.000Z',
          },
        ],
      },
    ],
    approvals: [
      {
        id: 'apr1',
        taskId: 't1',
        title: '确认发布 api',
        reason: '策略门禁',
        status: 'approved',
        createdAt: '2026-12-30T08:07:00.000Z',
        decidedAt: '2026-12-30T08:08:00.000Z',
      },
    ],
    recentDeployments: [],
  };

  const timeline = buildMergedIssueTimeline(issueKey, snap);
  // Persisted deploy for 'api' must NOT be duplicated by legacy dep1
  assert.equal(timeline.filter((e) => e.kind === 'deploy').length, 1);
  // Historical dispatch, approval_request, approval_decision, task_finished reconstructed cleanly
  assert.equal(timeline.filter((e) => e.kind === 'dispatched').length, 1);
  assert.equal(timeline.filter((e) => e.kind === 'approval_request').length, 1);
  assert.equal(timeline.filter((e) => e.kind === 'approval_decision').length, 1);
  assert.equal(timeline.filter((e) => e.kind === 'task_finished').length, 1);
  // Chronological sort: dispatched (08:00) -> commit_push (08:05) -> ... -> task_finished (08:16)
  assert.equal(timeline[0].kind, 'dispatched');
  assert.equal(timeline[timeline.length - 1].kind, 'task_finished');

  const summary = summarizeIssueTimeline(timeline);
  assert.equal(summary.commits, 1);
  assert.equal(summary.pushes, 1);
  assert.equal(summary.deploys, 1);
  assert.equal(summary.resolved, true);
  assert.equal(summary.lastAssignedTo, 'QA');
});

// ============================================================================
// 10. Thread Diff Baseline Filtering (Pre-existing Dirty Repo Noise Suppression)
// ============================================================================
test('captureRepoDirtyBaseline + getRepoDiffSummary hides untouched pre-existing dirty files and surfaces only thread edits', async () => {
  const dir = makeTempDir('diff-baseline');
  const git = (args) =>
    new Promise((resolve, reject) => {
      const p = spawn('git', args, { cwd: dir });
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')} exited ${code}`))));
    });
  try {
    await git(['init']);
    await git(['config', 'user.email', 'ci@agenti.local']);
    await git(['config', 'user.name', 'Agenti CI']);
    fs.writeFileSync(path.join(dir, 'base.txt'), 'v1\n');
    await git(['add', 'base.txt']);
    await git(['commit', '-m', 'init']);

    // Pre-existing uncommitted noise before thread starts
    fs.writeFileSync(path.join(dir, 'preexisting-dirty.txt'), 'old local wip\n');
    fs.writeFileSync(path.join(dir, 'base.txt'), 'v1\nlocal-wip\n');

    const baseline = await captureRepoDirtyBaseline(dir);
    assert.ok(baseline['preexisting-dirty.txt']);
    assert.ok(baseline['base.txt']);

    // Pure chat turn touches nothing -> diff must be clean (0 files)
    const beforeEdit = await getRepoDiffSummary(dir, 'HEAD', baseline);
    assert.equal(beforeEdit.files.length, 0);

    // Now the agent actually creates a new file during the thread -> ONLY that file appears
    fs.writeFileSync(path.join(dir, 'agent-fix.txt'), 'fixed by agent\n');
    const afterEdit = await getRepoDiffSummary(dir, 'HEAD', baseline);
    assert.equal(afterEdit.files.length, 1);
    assert.equal(afterEdit.files[0].path, 'agent-fix.txt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 12. Structured Decision Approval Options & Prose Fallback Extraction
// ============================================================================
test('approvalOptions normalizes explicit options, extracts 方案 A/B/C from assistant message, and formats resume prompt', () => {
  const {
    normalizeApprovalOptions,
    extractApprovalOptionsFromText,
    resolveApprovalOptions,
    formatSelectedOptionNote,
    formatOptionShortBadge,
  } = approvalOptsMod.default || approvalOptsMod;

  const explicit = normalizeApprovalOptions([
    { id: 'A', label: '方案 A（推荐）', description: '后端补充字段并转派前端', recommended: true },
    '方案 B（纯前端放开）：后端暂不改动，直接转派前端解除禁用',
  ]);
  assert.equal(explicit.length, 2);
  assert.equal(explicit[0].id, 'A');
  assert.equal(explicit[0].recommended, true);
  assert.equal(explicit[1].id, 'B');
  assert.equal(explicit[1].label, '方案 B（纯前端放开）');
  assert.equal(formatOptionShortBadge(explicit[0]), '方案 A');

  const assistantMsg = [
    '**待确认决策（审批单 `apr-demo-001`）**',
    '请在审批中确认以下处理方案之一：',
    '- **方案 A（推荐，对齐旧版 v3.9+）**：后端 `sample-svc` 在 `RecordVO` 补充返回 `location` 字段，并转派前端；',
    '- **方案 B（纯前端放开）**：后端暂不改动，直接解除前端表单禁用由用户手填；',
    '- **方案 C（先转产品确认）**：先转派产品明确口径后再排期处理。',
  ].join('\n');

  const extracted = extractApprovalOptionsFromText(assistantMsg);
  assert.equal(extracted.length, 3);
  assert.equal(extracted[0].id, 'A');
  assert.equal(extracted[0].recommended, true);
  assert.ok(extracted[0].description.includes('sample-svc'));
  assert.equal(extracted[1].id, 'B');
  assert.equal(extracted[2].id, 'C');

  const resolved = resolveApprovalOptions(
    {
      kind: 'decision',
      reason: '需人工确认处理方案',
      preview: {},
    },
    [{ role: 'assistant', text: assistantMsg, createdAt: '2026-12-30T10:00:00.000Z' }],
  );
  assert.equal(resolved.length, 3);
  assert.equal(formatOptionShortBadge(resolved[0]), '方案 A');
  assert.equal(
    formatOptionShortBadge({ id: 'opt-a', label: '方案 A：后端收紧昨日夜班返回条件并避免同班次重复' }),
    '方案 A',
  );
  assert.equal(
    formatOptionShortBadge({ id: 'opt-x', label: '这是一个特别特别长的无冒号选项标签文本' }).length <= 10,
    true,
  );

  // Duration calculation excludes idle user waits between turns and overrides T3 1-2s enqueue stubs
  const {
    computeActiveMessagesDurationMs,
    computeTurnDurationMs,
    computeTaskDisplayDurationMs,
  } = formattersMod.default || formattersMod;
  const sampleMsgs = [
    { role: 'system', text: 'auto-triage', createdAt: '2026-12-31T01:00:00.000Z' },
    { role: 'user', text: 'turn 1', createdAt: '2026-12-31T01:00:10.000Z' },
    { role: 'assistant', text: 'reply 1', createdAt: '2026-12-31T01:02:10.000Z' }, // 120s
    // 20-minute idle user gap excluded!
    { role: 'user', text: 'turn 2', createdAt: '2026-12-31T01:22:10.000Z' },
    { role: 'assistant', text: 'step 2a', createdAt: '2026-12-31T01:23:00.000Z' }, // 50s
    { role: 'assistant', text: 'step 2b', createdAt: '2026-12-31T01:24:10.000Z' }, // 120s total for turn 2
  ];
  assert.equal(computeActiveMessagesDurationMs(sampleMsgs), 240_000);
  assert.equal(computeTurnDurationMs(sampleMsgs, 2), 120_000);
  assert.equal(computeTurnDurationMs(sampleMsgs, 5), 120_000);
  assert.equal(
    computeTaskDisplayDurationMs({
      agentKind: 't3',
      messages: sampleMsgs,
      totalDurationMs: 1_500, // bogus CLI enqueue stub
      lastDurationMs: 1_200,
    }),
    240_000,
  );
  assert.equal(
    computeTaskDisplayDurationMs({
      agentKind: 'codex',
      messages: sampleMsgs,
      totalDurationMs: 95_000,
      lastDurationMs: 95_000,
    }),
    95_000,
  );

  const note = formatSelectedOptionNote(resolved[1], '优先今天发版');
  assert.ok(note.startsWith('选择方案 B（纯前端放开）：'));
  assert.ok(note.includes('补充说明：优先今天发版'));

  const resumeMsg = buildApprovalResumeMessage({
    approval: {
      id: 'apr-demo-001',
      taskId: 'task-1',
      kind: 'decision',
      title: '确认字段处理方案',
      reason: '需人工确认处理方案',
      targetDigest: 'd',
      preview: { options: resolved },
      status: 'approved',
      createdAt: '2026-12-30T10:00:00.000Z',
      expiresAt: '2026-12-31T10:00:00.000Z',
      consumed: true,
    },
    approved: true,
    userNote: note,
  });
  assert.ok(resumeMsg.includes('用户已选定方案'));
  assert.ok(resumeMsg.includes('方案 B（纯前端放开）'));
});

// ============================================================================
// 13. DispatchQueue FIFO/Dynamic Concurrency + Process Tree Abort Kill
// ============================================================================
test('DispatchQueue drains queued tasks on finish/cancel/external-release/maxConcurrent increase and spawnCommand kills grandchild tree on abort', async () => {
  const { DispatchQueue } = dispatchQueueMod.default || dispatchQueueMod;
  const { spawnCommand } = cliMod.default || cliMod;

  let maxConcurrent = 2;
  const started = [];
  const resolvers = new Map();
  const makeJob = (id) => () =>
    new Promise((resolve) => {
      started.push(id);
      resolvers.set(id, resolve);
    });

  const q = new DispatchQueue({ getMaxConcurrent: () => maxConcurrent });
  q.enqueue('t1', makeJob('t1'));
  q.enqueue('t2', makeJob('t2'));
  q.enqueue('t3', makeJob('t3'));
  q.enqueue('t4', makeJob('t4'));

  // Wait for microtask start
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(started, ['t1', 't2']);
  assert.equal(q.getActiveCount(), 2);
  assert.equal(q.getQueuedCount(), 2);

  // Completing t1 immediately starts t3 (FIFO)
  resolvers.get('t1')();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(started, ['t1', 't2', 't3']);
  assert.equal(q.getQueuedCount(), 1);

  // Raising maxConcurrent from 2 -> 3 and calling drain immediately starts t4
  maxConcurrent = 3;
  q.drain();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(started, ['t1', 't2', 't3', 't4']);
  assert.equal(q.getActiveCount(), 3);

  // External async task (T3 Code thread) holds slot until released
  maxConcurrent = 2;
  resolvers.get('t2')();
  resolvers.get('t3')();
  resolvers.get('t4')();
  await new Promise((r) => setTimeout(r, 20));
  q.markExternalActive('ext1');
  q.markExternalActive('ext2');
  q.enqueue('t5', makeJob('t5'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(q.isQueued('t5'), true);
  assert.equal(started.includes('t5'), false);

  q.releaseExternal('ext1');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(started.includes('t5'), true);
  resolvers.get('t5')();
  q.releaseExternal('ext2');
  await new Promise((r) => setTimeout(r, 20));

  // Verify lowering maxConcurrent preserves FIFO order when jobs finish
  maxConcurrent = 2;
  q.enqueue('a1', makeJob('a1'));
  q.enqueue('a2', makeJob('a2'));
  q.enqueue('a3', makeJob('a3'));
  q.enqueue('a4', makeJob('a4'));
  await new Promise((r) => setTimeout(r, 20));
  maxConcurrent = 1;
  resolvers.get('a1')();
  await new Promise((r) => setTimeout(r, 20));
  // Active is still 1 (a2), so neither a3 nor a4 starts yet
  assert.equal(started.includes('a3'), false);
  assert.equal(started.includes('a4'), false);
  resolvers.get('a2')();
  await new Promise((r) => setTimeout(r, 20));
  // a3 MUST start before a4 (FIFO preserved)
  assert.equal(started.includes('a3'), true);
  assert.equal(started.includes('a4'), false);
  resolvers.get('a3')();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(started.includes('a4'), true);
  resolvers.get('a4')();

  // Verify spawnCommand kills grandchild process tree on abort (no orphan heartbeat writes)
  const dir = makeTempDir('kill-tree');
  const beatFile = path.join(dir, 'beat.txt');
  try {
    const childCode = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const beat = process.argv[1];
      const grand = spawn(process.execPath, ['-e', "setInterval(() => require('node:fs').appendFileSync(process.argv[1], 'x'), 50)", beat], { stdio: 'ignore' });
      console.log('GRAND_PID=' + grand.pid);
      setInterval(() => {}, 1000);
    `;
    const ctrl = new AbortController();
    let grandPid = 0;
    const p = spawnCommand(process.execPath, ['-e', childCode, beatFile], {
      signal: ctrl.signal,
      timeoutMs: 10_000,
      onChunk: (chunk) => {
        const m = String(chunk).match(/GRAND_PID=(\d+)/);
        if (m) grandPid = Number(m[1]);
      },
    });
    const waitStart = Date.now();
    while (!grandPid && Date.now() - waitStart < 4000) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(grandPid > 0, 'grandchild pid must be captured');
    await new Promise((r) => setTimeout(r, 120));
    ctrl.abort();
    await assert.rejects(() => p, /TASK_ABORTED/);
    // Grandchild must already be dead the moment TASK_ABORTED settles (no orphan git locks or runaway workers)
    assert.throws(() => process.kill(grandPid, 0), 'grandchild process must be dead when abort rejects');
    const countAfterAbort = fs.existsSync(beatFile) ? fs.readFileSync(beatFile, 'utf8').length : 0;
    await new Promise((r) => setTimeout(r, 300));
    const countLater = fs.existsSync(beatFile) ? fs.readFileSync(beatFile, 'utf8').length : 0;
    assert.equal(countLater, countAfterAbort, 'grandchild process must stop writing after abort');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 14. T3 State Sync Race Guard & Message Merge Preservation
// ============================================================================
test('shouldIgnoreStaleT3Idle prevents premature completed flip after send and mergeSyncedT3Messages preserves system notices & meta', () => {
  const { shouldIgnoreStaleT3Idle, mergeSyncedT3Messages } = runnerMod.default || runnerMod;

  const now = 10_000;
  // Stale idle from previous run inside 6s grace window must be ignored
  assert.equal(
    shouldIgnoreStaleT3Idle({
      state: { status: 'completed', activeRunId: undefined, latestRunId: 'run-1' },
      nowMs: now,
      graceUntilMs: now + 4000,
      prevRunId: 'run-1',
    }),
    true,
  );
  // Once latestRunId advances to run-2, completed IS respected immediately
  assert.equal(
    shouldIgnoreStaleT3Idle({
      state: { status: 'completed', activeRunId: undefined, latestRunId: 'run-2' },
      nowMs: now,
      graceUntilMs: now + 4000,
      prevRunId: 'run-1',
    }),
    false,
  );
  // Once grace expires, completed IS respected
  assert.equal(
    shouldIgnoreStaleT3Idle({
      state: { status: 'completed', activeRunId: undefined, latestRunId: 'run-1' },
      nowMs: now + 6000,
      graceUntilMs: now + 4000,
      prevRunId: 'run-1',
    }),
    false,
  );
  // activeRunId present -> never ignored (status is running anyway)
  assert.equal(
    shouldIgnoreStaleT3Idle({
      state: { status: 'running', activeRunId: 'run-2', latestRunId: 'run-2' },
      nowMs: now,
      graceUntilMs: now + 4000,
      prevRunId: 'run-1',
    }),
    false,
  );

  // Message merge preserves local system messages and existing createdAt/meta/steps
  const local = [
    { role: 'system', text: '🤖 自动分诊接单', createdAt: '2026-12-30T10:00:00.000Z' },
    { role: 'user', text: '修一下 #1', createdAt: '2026-12-30T10:00:01.000Z' },
    {
      role: 'assistant',
      text: '已定位',
      createdAt: '2026-12-30T10:00:05.000Z',
      meta: { agentName: 'T3 Code' },
    },
  ];
  const unchanged = mergeSyncedT3Messages(local, [
    { role: 'user', text: '修一下 #1' },
    { role: 'assistant', text: '已定位' },
  ]);
  assert.equal(unchanged.changed, false);

  const updated = mergeSyncedT3Messages(local, [
    { role: 'user', text: '修一下 #1' },
    { role: 'assistant', text: '已定位' },
    { role: 'assistant', text: '已完成修复并发布' },
  ]);
  assert.equal(updated.changed, true);
  assert.equal(updated.messages.filter((m) => m.role === 'system').length, 1);
  assert.equal(
    updated.messages.find((m) => m.text === '已定位')?.createdAt,
    '2026-12-30T10:00:05.000Z',
  );
  assert.equal(updated.messages.find((m) => m.text === '已定位')?.meta?.agentName, 'T3 Code');
  assert.ok(updated.messages.some((m) => m.text === '已完成修复并发布'));
  assert.equal(updated.messages[0].role, 'system');
  assert.equal(updated.messages[updated.messages.length - 1].text, '已完成修复并发布');
});

// ============================================================================
// 15. Read-Only SQL & Redis Security Guard (5-Layer Defense)
// ============================================================================
test('sqlGuard allows safe read-only queries and blocks injections, CTE writes, comments, locks, and Redis writes', () => {
  assert.equal(validateReadOnlySql("SELECT id, name FROM orders WHERE note = 'DROP TABLE users; DELETE' LIMIT 10;").ok, true);
  assert.equal(validateReadOnlySql('WITH recent AS (SELECT id FROM t_order WHERE status = 1) SELECT * FROM recent').ok, true);
  assert.equal(validateReadOnlySql('EXPLAIN SELECT * FROM users WHERE id = 1').ok, true);
  assert.equal(validateReadOnlySql('SHOW TABLES').ok, true);
  assert.equal(validateReadOnlySql('DESCRIBE orders').ok, true);

  assert.equal(validateReadOnlySql('DELETE FROM users WHERE id = 1').ok, false);
  assert.equal(validateReadOnlySql('UPDATE users SET role = 1').ok, false);
  assert.equal(validateReadOnlySql('SELECT 1; DROP TABLE users').ok, false);
  assert.equal(validateReadOnlySql('SELECT 1 /*!50000 ; DELETE FROM users */').ok, false);
  assert.equal(validateReadOnlySql('WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d').ok, false);
  assert.equal(validateReadOnlySql("SELECT * FROM users INTO OUTFILE '/tmp/x'").ok, false);
  assert.equal(validateReadOnlySql('SELECT * FROM orders WHERE id = 1 FOR UPDATE').ok, false);
  assert.equal(validateReadOnlySql('SELECT SLEEP(10)').ok, false);
  assert.equal(validateReadOnlySql('SELECT pg_sleep(5)').ok, false);

  assert.equal(clampRowLimit(undefined), 50);
  assert.equal(clampRowLimit(9999), 200);
  assert.equal(clampRowLimit(12), 12);

  assert.equal(validateReadOnlyRedisCommand('GET user:1001').ok, true);
  assert.equal(validateReadOnlyRedisCommand('HGETALL session:abc').ok, true);
  assert.equal(validateReadOnlyRedisCommand('SET user:1001 hacked').ok, false);
  assert.equal(validateReadOnlyRedisCommand('KEYS *').ok, false);
  assert.equal(validateReadOnlyRedisCommand('FLUSHALL').ok, false);
  assert.equal(validateReadOnlyRedisCommand('GET k1; DEL k1').ok, false);
});

// ============================================================================
// 16. Worktree Integration (Zero Dirty Primary Pollution, Conflict Abort, Safe GC)
// ============================================================================
test('integrateWorktreeToTargetBranch merges cleanly even with dirty primary repo, detects conflicts, and safeRemoveGitWorktree protects dirty worktrees', async () => {
  const { execFileSync } = await import('node:child_process');
  const root = makeTempDir('wt-integrate');
  const remoteDir = path.join(root, 'remote.git');
  const repoDir = path.join(root, 'app-repo');
  const wtDir = path.join(root, '.agent-one-worktrees', 'app-repo-fix-issue-99');

  try {
    fs.mkdirSync(remoteDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '--bare', remoteDir]);
    execFileSync('git', ['init', '-b', 'develop', repoDir]);
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@agent-one.local']);
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Agent One Test']);
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['-C', repoDir, 'add', 'app.txt']);
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
    execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', remoteDir]);
    execFileSync('git', ['-C', repoDir, 'push', '-u', 'origin', 'develop']);

    fs.mkdirSync(path.dirname(wtDir), { recursive: true });
    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-B', 'fix/issue-99', wtDir, 'develop']);

    // Developer has uncommitted edits in primary repoDir on develop
    fs.writeFileSync(path.join(repoDir, 'dev-wip.txt'), 'do not clobber me\n', 'utf8');

    // Agent commits fix in worktree
    fs.writeFileSync(path.join(wtDir, 'fix.txt'), 'bug fixed\n', 'utf8');
    execFileSync('git', ['-C', wtDir, 'add', 'fix.txt']);
    execFileSync('git', ['-C', wtDir, 'commit', '-m', 'fix: issue 99']);

    const merged = await integrateWorktreeToTargetBranch({
      repoPath: repoDir,
      workDir: wtDir,
      targetBranch: 'develop',
      strategy: 'merge-to-base',
      push: true,
    });
    assert.equal(merged.ok, true, merged.summary);
    assert.equal(merged.pushed, true);
    assert.equal(merged.targetBranch, 'develop');
    assert.equal(fs.readFileSync(path.join(repoDir, 'dev-wip.txt'), 'utf8'), 'do not clobber me\n');
    const remoteFiles = execFileSync('git', ['--git-dir', remoteDir, 'ls-tree', '-r', '--name-only', 'develop'], {
      encoding: 'utf8',
    });
    assert.ok(remoteFiles.includes('fix.txt'));

    // Conflict scenario on second worktree
    const wtConflict = path.join(root, '.agent-one-worktrees', 'app-repo-fix-conflict');
    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-B', 'fix/conflict', wtConflict, 'HEAD~0']);
    // Advance origin/develop via wtDir editing app.txt
    fs.writeFileSync(path.join(wtDir, 'app.txt'), 'develop-side\n', 'utf8');
    execFileSync('git', ['-C', wtDir, 'add', 'app.txt']);
    execFileSync('git', ['-C', wtDir, 'commit', '-m', 'develop edit']);
    const merged2 = await integrateWorktreeToTargetBranch({
      repoPath: repoDir,
      workDir: wtDir,
      targetBranch: 'develop',
      strategy: 'merge-to-base',
      push: true,
    });
    assert.equal(merged2.ok, true);

    // Now edit app.txt differently in wtConflict -> must abort cleanly with conflictFiles
    fs.writeFileSync(path.join(wtConflict, 'app.txt'), 'conflict-side\n', 'utf8');
    execFileSync('git', ['-C', wtConflict, 'add', 'app.txt']);
    execFileSync('git', ['-C', wtConflict, 'commit', '-m', 'conflicting edit']);
    const conflictRes = await integrateWorktreeToTargetBranch({
      repoPath: repoDir,
      workDir: wtConflict,
      targetBranch: 'develop',
      strategy: 'merge-to-base',
      push: true,
    });
    assert.equal(conflictRes.ok, false);
    assert.ok(Array.isArray(conflictRes.conflictFiles) && conflictRes.conflictFiles.includes('app.txt'));

    // Dirty worktree cannot be removed without force
    fs.writeFileSync(path.join(wtDir, 'unsaved.tmp'), 'dirty', 'utf8');
    const refusedRm = await safeRemoveGitWorktree(repoDir, wtDir, { integratedIntoBranch: 'develop' });
    assert.equal(refusedRm.ok, false);

    // Clean worktree removes cleanly
    fs.unlinkSync(path.join(wtDir, 'unsaved.tmp'));
    const cleanRm = await safeRemoveGitWorktree(repoDir, wtDir, { integratedIntoBranch: 'develop' });
    assert.equal(cleanRm.ok, true, cleanRm.message);
    assert.equal(fs.existsSync(wtDir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 17. Closure Integrity Guards, Dirty Deploy Guard, Plan Approval & External Close Expiry
// ============================================================================
test('PolicyGate v0.2 blocks hallucinated full-auto resolve on failed/undeployed builds, blocks dirty current-branch deploy, and expires pending approvals cleanly', () => {
  const gate = new PolicyGateRuntime({ ttlMs: 60_000 });

  const resFailedDep = evaluatePolicyGate({
    tool: 'issue_resolve',
    globalAllowAutonomous: true,
    autonomyLevel: 'full-auto',
    workMode: 'current-branch-fix',
    gates: DEFAULT_SAFETY_GATES,
    hasValidApprovalToken: false,
    hasUnresolvedDeployFailure: true,
  });
  assert.equal(resFailedDep.decision, 'require_approval');
  assert.ok(resFailedDep.riskSignals.includes('unresolved_deploy_failure'));

  const resUndeployed = evaluatePolicyGate({
    tool: 'issue_resolve',
    globalAllowAutonomous: true,
    autonomyLevel: 'full-auto',
    workMode: 'current-branch-fix',
    gates: DEFAULT_SAFETY_GATES,
    hasValidApprovalToken: false,
    hasUndeployedCodeChanges: true,
  });
  assert.equal(resUndeployed.decision, 'require_approval');
  assert.ok(resUndeployed.riskSignals.includes('undeployed_code_changes'));

  const resDirtyDeploy = evaluatePolicyGate({
    tool: 'deploy_run',
    globalAllowAutonomous: true,
    autonomyLevel: 'full-auto',
    workMode: 'current-branch-fix',
    gates: DEFAULT_SAFETY_GATES,
    hasValidApprovalToken: false,
    hasDirtyUnrelatedFiles: true,
  });
  assert.equal(resDirtyDeploy.decision, 'require_approval');
  assert.ok(resDirtyDeploy.riskSignals.includes('dirty_unrelated_files'));

  const planCheck1 = gate.checkWriteGate({
    taskId: 't-plan',
    tool: 'deploy_run_plan',
    globalAllowAutonomous: true,
    autonomyLevel: 'full-auto',
    workMode: 'current-branch-fix',
    gates: DEFAULT_SAFETY_GATES,
    targetServiceCount: 3,
    targetPayloadForDigest: { planSteps: ['common', 'svc-a', 'svc-b'] },
    approvalTitle: '拓扑发布 3 步',
    approvalPreview: { services: ['common', 'svc-a', 'svc-b'] },
  });
  assert.equal(planCheck1.evaluation.decision, 'require_approval');
  assert.equal(planCheck1.approval.kind, 'multi-service-deploy');

  const approved = gate.approve(planCheck1.approval.id);
  assert.equal(approved.ok, true);
  assert.ok(approved.token);

  const planCheck2 = gate.checkWriteGate({
    taskId: 't-plan',
    tool: 'deploy_run_plan',
    globalAllowAutonomous: true,
    autonomyLevel: 'full-auto',
    workMode: 'current-branch-fix',
    gates: DEFAULT_SAFETY_GATES,
    approvalToken: approved.token,
    targetServiceCount: 3,
    targetPayloadForDigest: { planSteps: ['common', 'svc-a', 'svc-b'] },
    approvalTitle: '拓扑发布 3 步',
    approvalPreview: { services: ['common', 'svc-a', 'svc-b'] },
  });
  assert.equal(planCheck2.evaluation.decision, 'allow');

  const pending = gate.createApprovalRequest({
    taskId: 't-ext-close',
    kind: 'deploy',
    title: '发版确认',
    reason: 'wait',
    targetDigest: 'd1',
    preview: {},
  });
  const expired = gate.expireApprovalsForTask('t-ext-close', '远端已关闭');
  assert.equal(expired.length, 1);
  assert.equal(gate.getApproval(pending.id).status, 'expired');
});

// ============================================================================
// 18. Post-Deploy HTTP Verify Probe (SSRF Allowlist, Secret Header Interpolation, Log Delta)
// ============================================================================
test('runHttpVerifyProbe enforces SSRF allowlist, interpolates secret env headers, and detects new error log lines', async () => {
  const http = await import('node:http');
  let receivedAuth = '';
  let logPhase = 0;

  const srv = http.createServer((req, res) => {
    receivedAuth = String(req.headers.authorization || '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: 'order-ok' }));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  try {
    const mockConfig = {
      servers: [],
      services: [],
      environments: [
        {
          id: 'env-1',
          name: 'Test Env',
          enabled: true,
          repoPath: '',
          databases: [],
          services: [{ id: 'ep-gw', name: 'Test Gateway', url: `http://127.0.0.1:${port}` }],
          envVars: [{ id: 'v1', key: 'API_TOKEN', value: 'secret-token-xyz', secret: true }],
        },
      ],
    };

    assert.equal(isUrlAllowedForVerify('http://169.254.169.254/latest/meta-data/', mockConfig, mockConfig.environments).ok, false);
    assert.equal(isUrlAllowedForVerify('https://unlisted-evil.example.com/api', mockConfig, mockConfig.environments).ok, false);

    const cleanRes = await runHttpVerifyProbe({
      config: mockConfig,
      envProfiles: mockConfig.environments,
      endpointId: 'ep-gw',
      url: '/api/orders',
      headers: { Authorization: 'Bearer {{ENV.API_TOKEN}}' },
      expectStatus: 200,
      expectBodyContains: 'order-ok',
      watchService: { id: 'svc-1', name: 'order-api' },
      fetchServiceLogs: async () => {
        logPhase += 1;
        return logPhase === 1 ? 'INFO startup complete' : 'INFO startup complete\nINFO GET /api/orders 200';
      },
    });
    assert.equal(cleanRes.ok, true);
    assert.equal(receivedAuth, 'Bearer secret-token-xyz');
    assert.equal(cleanRes.logDeltaClean, true);

    logPhase = 0;
    const errLogRes = await runHttpVerifyProbe({
      config: mockConfig,
      envProfiles: mockConfig.environments,
      endpointId: 'ep-gw',
      url: '/api/orders',
      expectStatus: 200,
      watchService: { id: 'svc-1', name: 'order-api' },
      fetchServiceLogs: async () => {
        logPhase += 1;
        return logPhase === 1
          ? 'INFO startup complete'
          : 'INFO startup complete\nERROR java.lang.NullPointerException: orderId is null';
      },
    });
    assert.equal(errLogRes.ok, false);
    assert.equal(errLogRes.logDeltaClean, false);
    assert.ok(errLogRes.newErrorLines.includes('NullPointerException'));
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// ============================================================================
// 19. Scoped Memory Isolation, Zero-Plaintext DB Prompt, BM25 Case Search & Metrics
// ============================================================================
test('Scoped memory isolates services, delivery prompt redacts DB passwords by default, BM25 ranks similar historical cases, and telemetry metrics compute accurately', () => {
  const entries = [
    { id: 'm1', rule: '全局：修复后必须写明复测步骤', category: 'workflow', scope: 'global', enabled: true, createdAt: '', updatedAt: '' },
    { id: 'm2', rule: 'order-api 使用 del_flag=0 软删除', category: 'code', scope: 'service', scopeTargetId: 'svc-order', scopeLabel: '服务:order-api', enabled: true, createdAt: '', updatedAt: '' },
    { id: 'm3', rule: 'admin-web 需先 pnpm lint', category: 'code', scope: 'service', scopeTargetId: 'svc-web', scopeLabel: '服务:admin-web', enabled: true, createdAt: '', updatedAt: '' },
  ];
  const forOrder = selectScopedMemoriesForTask({ entries, serviceIds: ['svc-order'] });
  assert.equal(forOrder.globalLines.length, 1);
  assert.equal(forOrder.scopedLines.length, 1);
  assert.ok(forOrder.scopedLines[0].rule.includes('del_flag=0'));

  const promptText = buildDeliveryPrompt({
    taskId: 'task-1',
    issue: {
      key: 'z:101',
      externalId: '101',
      sourceId: 'z',
      sourceName: 'Zentao',
      sourceKind: 'zentao',
      projectName: 'Demo',
      title: '订单导出报错',
      status: 'active',
      priority: '1',
      assignee: 'dev',
      openedDate: '2026-12-30',
      webUrl: '',
      descriptionText: '点击导出报错',
      attachments: [],
    },
    mode: 'worktree-fix',
    autonomyLevel: 'full-auto',
    gates: DEFAULT_SAFETY_GATES,
    templateContent: FULL_AUTO_MCP_TEMPLATE,
    memoryEntries: entries,
    services: [{ id: 'svc-order', name: 'order-api', enabled: true, stack: 'maven', build: { stack: 'maven', repoPath: '/tmp/order' } }],
    envProfiles: [
      {
        id: 'env-1',
        name: 'Test DB',
        enabled: true,
        repoPath: '',
        databases: [
          {
            id: 'db-main',
            name: '订单只读库',
            kind: 'mysql',
            host: '127.0.0.1',
            port: '3306',
            database: 'orders',
            username: 'ro_user',
            password: 'SUPER_SECRET_DB_PASSWORD',
            readOnly: true,
          },
        ],
        services: [],
        envVars: [{ id: 'ev1', key: 'API_SECRET', value: 'TOP_SECRET_TOKEN_999', secret: true }],
      },
    ],
  });
  assert.equal(promptText.includes('SUPER_SECRET_DB_PASSWORD'), false);
  assert.equal(promptText.includes('TOP_SECRET_TOKEN_999'), false);
  assert.ok(promptText.includes('env_db_query'));
  assert.ok(promptText.includes('del_flag=0'));
  assert.equal(promptText.includes('pnpm lint'), false);

  const hits = searchSimilarHistoricalCases({
    query: '订单导出 OrderExportService NullPointerException',
    tasks: [
      {
        id: 't-old-1',
        issueKey: 'z:55',
        externalId: '55',
        issueTitle: '订单列表导出 Excel 报空指针异常',
        primaryServiceId: 'svc-order',
        status: 'completed',
        summary: 'OrderExportService 处理空客户名时触发 NullPointerException，已补充判空',
        messages: [],
        updatedAt: '2026-12-20T00:00:00Z',
        createdAt: '2026-12-20T00:00:00Z',
      },
      {
        id: 't-old-2',
        issueKey: 'z:66',
        externalId: '66',
        issueTitle: '登录页按钮样式对齐偏差',
        primaryServiceId: 'svc-web',
        status: 'completed',
        summary: '调整 LoginButton CSS 边距',
        messages: [],
        updatedAt: '2026-12-21T00:00:00Z',
        createdAt: '2026-12-21T00:00:00Z',
      },
    ],
    issueEvents: {
      'z:55': [
        {
          id: 'e1',
          issueKey: 'z:55',
          kind: 'commit_push',
          status: 'success',
          title: '提交',
          createdAt: '2026-12-20T00:00:00Z',
          meta: { files: ['src/main/java/OrderExportService.java'] },
        },
      ],
    },
    services: [{ id: 'svc-order', name: 'order-api' }],
    minScore: 0.5,
  });
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].externalId, '55');
  assert.deepEqual(hits[0].changedFiles, ['src/main/java/OrderExportService.java']);

  const metrics = computeAgentDeliveryMetrics({
    tasks: [
      { id: '1', status: 'completed', totalDurationMs: 60_000 },
      { id: '2', status: 'completed', totalDurationMs: 120_000 },
      { id: '3', status: 'failed', totalDurationMs: 30_000 },
    ],
    approvals: [{ id: 'a1' }, { id: 'a2' }],
    recentDeployments: [
      { id: 'd1', action: 'deploy', status: 'success' },
      { id: 'd2', action: 'deploy', status: 'success' },
      { id: 'd3', action: 'deploy', status: 'failed' },
    ],
    issueEvents: {
      'z:1': [{ kind: 'resolve', status: 'success' }],
      'z:2': [{ kind: 'resolve', status: 'success' }, { kind: 'reopened', status: 'warn' }],
    },
  });
  assert.equal(metrics.totalTasks, 3);
  assert.equal(metrics.completedTasks, 2);
  assert.equal(metrics.firstPassRate, 50);
  assert.equal(metrics.deploySuccessRate, 67);
  assert.equal(metrics.avgDurationMs, 70_000);
  assert.equal(metrics.approvalInterceptions, 2);

  // Stage 1 detail enrichment triage matches service mentioned in full detail description
  const enrichedDecision = triageIncomingIssue(
    {
      key: 'z:202',
      externalId: '202',
      sourceId: 'z',
      sourceName: 'Zentao',
      sourceKind: 'zentao',
      projectName: 'Demo',
      title: '导出失败',
      status: 'active',
      priority: '1',
      assignee: 'dev',
      openedDate: '2026-12-30',
      webUrl: '',
    },
    {
      rules: [],
      services: [
        {
          id: 'svc-order',
          name: 'order-api',
          enabled: true,
          stack: 'maven',
          build: { stack: 'maven', repoPath: '/tmp/order' },
          matchKeywords: ['OrderExportService'],
        },
      ],
      policy: { allowAutonomousExecution: true, defaultAutonomyLevel: 'approve-before-release', gates: DEFAULT_SAFETY_GATES },
      autonomy: { autoTriageNewIssues: true },
      dispatch: { defaultMode: 'worktree-fix', defaultRepoPath: '/tmp/fallback' },
    },
    {
      descriptionText: '调用 OrderExportService 导出时抛出异常',
      attachments: [{ title: 'error.png', isImage: true }],
      activities: [],
    },
  );
  assert.equal(enrichedDecision.shouldDispatch, true);
  assert.equal(enrichedDecision.matchedService?.id, 'svc-order');
  assert.equal(enrichedDecision.workMode, 'worktree-fix');
});

// ============================================================================
// 19. Lightweight Read-Only LLM Decision Layer (Vercel AI SDK + Zod + Multi-Provider + Usage)
// ============================================================================
test('llmHelper (Vercel AI SDK + Zod) normalizes endpoints, supports OpenAI/Anthropic/Google, redacts keys, tracks tokens, and enforces triage guardrails', async () => {
  const http = await import('node:http');

  assert.equal(
    normalizeLlmBaseUrl('https://api.deepseek.com', 'openai-compatible'),
    'https://api.deepseek.com/v1',
  );
  assert.equal(
    normalizeLlmEndpoint('https://api.deepseek.com', 'openai-compatible'),
    'https://api.deepseek.com/v1/chat/completions',
  );
  assert.equal(
    normalizeLlmEndpoint('https://api.deepseek.com/v1/', 'openai-compatible'),
    'https://api.deepseek.com/v1/chat/completions',
  );
  assert.equal(
    normalizeLlmEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1', 'openai-compatible'),
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
  );
  assert.equal(
    normalizeLlmEndpoint('https://api.anthropic.com', 'anthropic'),
    'https://api.anthropic.com/v1/messages',
  );
  assert.equal(
    normalizeLlmBaseUrl('https://generativelanguage.googleapis.com', 'google'),
    'https://generativelanguage.googleapis.com/v1beta',
  );
  assert.equal(
    normalizeLlmEndpoint('https://generativelanguage.googleapis.com/v1beta/', 'google'),
    'https://generativelanguage.googleapis.com/v1beta/models',
  );
  assert.throws(() => normalizeLlmEndpoint('file:///etc/passwd', 'openai-compatible'));

  let serverMode = 'openai-triage-downgrade';
  let sawResponseFormatRetry = false;
  let lastAuth = '';
  let lastUrl = '';
  const secretKey = 'sk-test-secret-999999';

  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      lastUrl = String(req.url || '');
      lastAuth = String(
        req.headers.authorization || req.headers['x-api-key'] || req.headers['x-goog-api-key'] || '',
      );

      if (serverMode === '401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Invalid key ${secretKey}` } }));
        return;
      }

      if (serverMode === 'retry-no-rf' && body.response_format) {
        sawResponseFormatRetry = true;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'response_format is not supported' } }));
        return;
      }

      if (req.url === '/v1/messages') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_test_1',
            type: 'message',
            role: 'assistant',
            model: 'mock-claude',
            content: [{ type: 'text', text: '已定位空指针并完成修复发版，请复测。' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 12, output_tokens: 10 },
          }),
        );
        return;
      }

      if (String(req.url || '').includes(':generateContent')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: 'Gemini 润色：已修复空指针并发布测试环境，请复测。' }],
                  role: 'model',
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 8, totalTokenCount: 22 },
          }),
        );
        return;
      }

      if (serverMode === 'thinking-truncated') {
        const reqMax = Number(body.max_tokens || body.max_completion_tokens || 0);
        if (reqMax < 1000) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl_think_1',
              object: 'chat.completion',
              model: 'qwen4-max',
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: '',
                    reasoning_content: '用户让我只回复 OK，先思考一下...',
                  },
                  finish_reason: 'length',
                },
              ],
              usage: { prompt_tokens: 18, completion_tokens: 256, total_tokens: 274 },
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl_think_2',
            object: 'chat.completion',
            model: 'qwen4-max',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: 'OK',
                  reasoning_content: '直接回复 OK',
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 18, completion_tokens: 12, total_tokens: 30 },
          }),
        );
        return;
      }

      let content = 'OK';
      if (serverMode === 'openai-triage-downgrade') {
        content = JSON.stringify({
          matchedServiceId: 'svc-pay',
          confidence: 'high',
          needHumanConfirm: true,
          reason: '涉及生产金额口径调整，需人工确认',
        });
      } else if (serverMode === 'openai-triage-match') {
        content = JSON.stringify({
          matchedServiceId: 'svc-pay',
          confidence: 'high',
          needHumanConfirm: false,
          reason: '报错栈明确属于支付服务',
        });
      } else if (serverMode === 'log-summary') {
        content = '数据库连接池耗尽导致请求超时\n建议检查最大连接数与慢 SQL';
      } else if (serverMode === 'memory' || serverMode === 'retry-no-rf') {
        content = JSON.stringify({
          rules: [
            { rule: '涉及支付金额改动必须先人工确认', category: 'workflow', reason: '风控约束' },
            { rule: '已存在的旧规则', category: 'general', reason: '重复项过滤' },
          ],
        });
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_test_1',
          object: 'chat.completion',
          model: 'mock-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
        }),
      );
    });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const baseLlm = {
    enabled: true,
    protocol: 'openai-compatible',
    baseUrl,
    apiKey: secretKey,
    model: 'mock-model',
    enableForTriage: true,
    enableForLogSummary: true,
    enableForMemoryExtract: true,
    enableForNotePolish: true,
    timeoutMs: 5000,
  };

  let usageStats = createEmptyLlmUsageStats();
  const trackUsage = (ev) => {
    usageStats = accumulateLlmUsage(usageStats, ev);
  };

  try {
    // 1. Key redaction on HTTP 401
    serverMode = '401';
    const errRes = await requestLlmChat(baseLlm, { user: 'ping' });
    assert.equal(errRes.ok, false);
    assert.ok(!String(errRes.error || '').includes(secretKey), 'API key must be redacted from errors');

    // 2. Triage safety guardrail: needHumanConfirm downgrades to analyze-only
    const fakeCfg = {
      llm: baseLlm,
      services: [
        {
          id: 'svc-pay',
          name: 'pay-service',
          enabled: true,
          stack: 'maven',
          build: { stack: 'maven', repoPath: '/tmp/pay' },
        },
      ],
      rules: [],
      autonomy: { autoTriageNewIssues: true },
      policy: {
        allowAutonomousExecution: false,
        defaultAutonomyLevel: 'approve-before-release',
        gates: DEFAULT_SAFETY_GATES,
      },
      dispatch: { defaultMode: 'worktree-fix' },
    };
    const fakeIssue = {
      key: 's:1',
      externalId: '1',
      sourceId: 's',
      sourceName: 'ZT',
      sourceKind: 'zentao',
      projectName: 'P',
      title: '结算异常',
      status: 'active',
      priority: '1',
      assignee: 'dev',
      openedDate: '2026-12-31',
      webUrl: '',
    };
    const baseDecision = {
      shouldDispatch: true,
      confidence: 'medium',
      workMode: 'worktree-fix',
      autonomyLevel: 'approve-before-release',
      reason: 'rule match',
    };

    serverMode = 'openai-triage-downgrade';
    const downgraded = await enhanceTriageWithLlm(fakeIssue, undefined, fakeCfg, baseDecision, trackUsage);
    assert.equal(downgraded.workMode, 'analyze-only');
    assert.equal(downgraded.autonomyLevel, 'analyze-only');
    assert.equal(downgraded.matchedService?.id, 'svc-pay');

    // 3. Even when LLM says high confidence & no confirm, global switch OFF prevents escalation
    serverMode = 'openai-triage-match';
    const capped = await enhanceTriageWithLlm(
      fakeIssue,
      undefined,
      fakeCfg,
      {
        shouldDispatch: false,
        confidence: 'low',
        workMode: 'analyze-only',
        autonomyLevel: 'analyze-only',
        reason: 'unmatched',
      },
      trackUsage,
    );
    assert.equal(capped.shouldDispatch, true);
    assert.equal(capped.autonomyLevel, 'analyze-only');
    assert.equal(lastAuth, `Bearer ${secretKey}`);

    // 4. Log summary prepends [AI 摘要] and preserves fallback line
    serverMode = 'log-summary';
    const logOut = await summarizeErrorLogWithLlm(
      'pay-service',
      'ERROR Connection pool exhausted while acquiring JDBC connection',
      'ERROR Connection pool exhausted',
      baseLlm,
      trackUsage,
    );
    assert.match(logOut, /\[AI 摘要\]/);
    assert.match(logOut, /ERROR Connection pool exhausted/);

    // 5. Memory extract retries without response_format on HTTP 400 and deduplicates
    serverMode = 'retry-no-rf';
    const mems = await extractMemoryWithLlm(
      '以后涉及支付金额改动必须先人工确认',
      'approval_note',
      { existingMemory: '- 已存在的旧规则' },
      baseLlm,
      trackUsage,
    );
    assert.equal(sawResponseFormatRetry, true);
    assert.equal(mems.length, 1);
    assert.equal(mems[0].category, 'workflow');

    // 6. Anthropic protocol & note polish disabled guard
    const disabledPolish = await polishHandoffNoteWithLlm(
      { action: 'resolve', issueExternalId: '1', issueTitle: 'T' },
      { ...baseLlm, enabled: false },
    );
    assert.equal(disabledPolish.ok, false);

    const antRes = await polishHandoffNoteWithLlm(
      {
        action: 'resolve',
        issueExternalId: '1',
        issueTitle: '空指针修复',
        taskSummary: '已完成修复并发布',
      },
      { ...baseLlm, protocol: 'anthropic', baseUrl: `http://127.0.0.1:${port}` },
      trackUsage,
    );
    assert.equal(antRes.ok, true);
    assert.match(antRes.note, /空指针/);
    assert.equal(lastAuth, secretKey);

    // 7. Google Gemini native protocol via @ai-sdk/google
    const googleRes = await polishHandoffNoteWithLlm(
      {
        action: 'resolve',
        issueExternalId: '2',
        issueTitle: '空指针修复',
        taskSummary: '已完成修复并发布',
      },
      {
        ...baseLlm,
        protocol: 'google',
        baseUrl: `http://127.0.0.1:${port}`,
        model: 'gemini-2.5-flash',
      },
      trackUsage,
    );
    assert.equal(googleRes.ok, true);
    assert.match(googleRes.note, /Gemini 润色/);
    assert.match(lastUrl, /\/v1beta\/models\/gemini-2\.5-flash:generateContent/);
    assert.equal(lastAuth, secretKey);

    // 8. Token usage statistics accurately aggregate across all 3 providers & features
    assert.equal(usageStats.totalCalls, 6);
    assert.equal(usageStats.promptTokens, 20 * 4 + 12 + 14);
    assert.equal(usageStats.completionTokens, 15 * 4 + 10 + 8);
    assert.equal(usageStats.totalTokens, 35 * 4 + 22 + 22);
    assert.equal(usageStats.byFeature.triage.calls, 2);
    assert.equal(usageStats.byFeature.log_summary.calls, 1);
    assert.equal(usageStats.byFeature.memory.calls, 1);
    assert.equal(usageStats.byFeature.note_polish.calls, 2);
    assert.equal(usageStats.lastModel, 'gemini-2.5-flash');
    assert.equal(usageStats.lastProtocol, 'google');

    // 9. Thinking/reasoning model (e.g. qwen4-max) returning reasoning_content + empty content on low max_tokens auto-retries and succeeds
    serverMode = 'thinking-truncated';
    const thinkProbe = await testLlmConnection({ ...baseLlm, model: 'qwen4-max' }, trackUsage);
    assert.equal(thinkProbe.ok, true);
    assert.match(thinkProbe.message, /qwen4-max/);
    assert.match(thinkProbe.message, /思考模型/);
    assert.equal(usageStats.byFeature.test.calls, 1);
    assert.equal(usageStats.byFeature.test.totalTokens, 274 + 30);

    // 10. Graceful fallback on unreachable server
    const fallbackLog = await summarizeErrorLogWithLlm(
      'pay-service',
      'ERROR timeout on downstream service call',
      'RAW_FALLBACK_LINE',
      { ...baseLlm, baseUrl: 'http://127.0.0.1:1/v1', timeoutMs: 3000 },
    );
    assert.equal(fallbackLog, 'RAW_FALLBACK_LINE');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// ============================================================================
// 20. CodeBuddy CLI headless allowedTools pre-authorization for agent-one MCP
// ============================================================================
test('buildCodeBuddyArgs pre-authorizes agent-one MCP tools (deferred & direct) before --permission-mode', () => {
  const { buildCodeBuddyArgs, CODEBUDDY_AGENT_ONE_ALLOWED_TOOLS } = runnerMod.default || runnerMod;
  const agent = {
    id: 'agent-codebuddy',
    name: 'CodeBuddy CLI',
    kind: 'codebuddy',
    enabled: true,
    model: 'hy4std',
    codebuddyPermissionMode: 'acceptEdits',
    extraArgs: '--max-turns 8',
  };
  const args = buildCodeBuddyArgs({
    agent,
    workDir: os.tmpdir(),
    mode: 'worktree-fix',
  });
  const allowedIdx = args.indexOf('--allowedTools');
  const permIdx = args.indexOf('--permission-mode');
  assert.ok(allowedIdx > 0, 'must include --allowedTools');
  assert.ok(permIdx > allowedIdx + CODEBUDDY_AGENT_ONE_ALLOWED_TOOLS.length, '--allowedTools must terminate at --permission-mode');
  assert.deepEqual(
    args.slice(allowedIdx + 1, permIdx),
    ['DeferExecuteTool(mcp__agent-one__*)', 'mcp__agent-one__*'],
  );
  assert.equal(args[permIdx + 1], 'acceptEdits');
  assert.ok(args.includes('--max-turns') && args.includes('8'));

  // analyze-only overrides permission mode to plan while keeping agent-one MCP read access
  const planArgs = buildCodeBuddyArgs({
    agent,
    workDir: os.tmpdir(),
    mode: 'analyze-only',
  });
  assert.equal(planArgs[planArgs.indexOf('--permission-mode') + 1], 'plan');
  assert.ok(planArgs.includes('DeferExecuteTool(mcp__agent-one__*)'));
});
