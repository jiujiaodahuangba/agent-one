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
const migratorMod = await import('../dist-electron/main/legacyMigrator.js');
const gateMod = await import('../dist-electron/main/mcp/policyGate.js');
const mcpMod = await import('../dist-electron/main/mcp/mcpServer.js');
const promptMod = await import('../dist-electron/shared/promptDefaults.js');

const {
  DEFAULT_SAFETY_GATES,
  evaluatePolicyGate,
  shouldAutoTriggerRule,
} = policyMod.default || policyMod;
const { analyzeWorkspaceImpact, buildServiceDependencyGraph } = impactMod.default || impactMod;
const { ReleaseQueue } = queueMod.default || queueMod;
const { ReleaseEngine } = engineMod.default || engineMod;
const { commitAndPushSelectedFiles } = gitMod.default || gitMod;
const { migrateLegacyConfigs } = migratorMod.default || migratorMod;
const { PolicyGateRuntime } = gateMod.default || gateMod;
const { AgentiMcpServer, AGENTI_MCP_TOOLS } = mcpMod.default || mcpMod;
const { createDefaultPromptTemplates, DEFAULT_PROMPT_TEMPLATE_ID, FULL_AUTO_MCP_TEMPLATE } =
  promptMod.default || promptMod;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agenti-test-${prefix}-`));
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
      remoteTempDir: '/tmp/agenti-deploy',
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
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Legacy BugPilot + Deploy Config Migrator
// ============================================================================
test('migrateLegacyConfigs merges BugPilot + Deploy configs and auto-links rules to services by repoPath', () => {
  const baseConfig = {
    sources: [],
    agents: [
      { id: 'agent-t3', name: 'T3 Code', kind: 't3', enabled: true, cliPath: '' },
      { id: 'agent-codex', name: 'OpenAI Codex', kind: 'codex', enabled: true, cliPath: '' },
    ],
    defaultAgentId: 'agent-codex',
    servers: [],
    services: [],
    rules: [],
    environments: [],
    policy: {
      allowAutonomousExecution: false,
      defaultAutonomyLevel: 'approve-before-release',
      gates: { ...DEFAULT_SAFETY_GATES },
    },
    monitor: { enabled: false, pollIntervalMinutes: 5, notifyOnAdded: true, notifyOnStatusChange: true },
    webhook: { enabled: false, port: 19886 },
    mcp: { enabled: true, preferredPort: 0, autoSyncBridge: true },
    toast: { durationSeconds: 60, playSound: true, notifyOnTaskFinished: true, notifyOnApprovalRequired: true },
    dispatch: {
      defaultRepoPath: '',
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
  const basePrefs = {
    savedContacts: [],
    recentBySource: {},
    lastBuildBySource: {},
    defaultResolveAssigneeBySource: {},
    defaultAssignAssigneeBySource: {},
    roleAssigneesBySource: {},
    lastConsumed: '',
    preferWebResolveBySource: {},
  };

  const repoBiz = path.join(os.tmpdir(), 'workspace', 'svc-biz');
  const repoSdk = path.join(os.tmpdir(), 'workspace', 'svc-sdk');

  const bugpilotRaw = {
    config: {
      sources: [
        {
          id: 'src-zt-1',
          name: 'Tracker #10',
          kind: 'zentao',
          enabled: true,
          baseUrl: 'http://tracker.local/api.php/v1',
          account: 'dev_user',
          password: 'enc:v1:FAKE_CIPHER',
        },
      ],
      agents: [{ id: 'agent-codex', name: 'Codex', kind: 'codex', enabled: true, cliPath: '', model: 'gpt-5.3' }],
      environments: [
        {
          id: 'env-biz',
          name: 'Biz DB',
          enabled: true,
          repoPath: repoBiz,
          databases: [{ id: 'db1', name: 'mysql', kind: 'mysql', host: '10.0.0.5', password: 'enc:v1:DB_CIPHER' }],
          services: [],
          envVars: [],
        },
      ],
      rules: [
        {
          id: 'rule-1',
          name: 'Biz Rule',
          enabled: true,
          sourceId: 'src-zt-1',
          keywords: 'order',
          repoPath: repoBiz,
          extraRepoPaths: [repoSdk],
          agentId: 'agent-codex',
          baseBranch: 'main',
          mode: 'current-branch-fix',
          autoDispatch: true,
          extraPrompt: 'run tests',
        },
      ],
      dispatch: {
        promptTemplates: [
          { id: 'tpl-user-1', name: 'Custom Team Flow', content: 'custom steps', builtin: false },
        ],
      },
    },
    workflowPrefs: {
      preferWebResolveBySource: { 'src-zt-1': true },
      roleAssigneesBySource: {
        'src-zt-1': [
          { id: 'r1', roleKey: 'frontend', roleLabel: '前端', value: 'fe_dev', account: 'fe_dev', label: 'FE Dev' },
        ],
      },
    },
  };

  const deployRaw = {
    config: {
      sshHost: '10.0.0.20',
      sshPort: 22,
      sshUsername: 'ops',
      authType: 'privateKey',
      privateKeyPath: '/home/ops/.ssh/id_rsa',
      containerName: 'runtime_box',
      startShPath: '/data/webapps/start.sh',
      startShBaseDir: '/data/webapps',
      startShJarDir: '/data/webapps/jars',
      startShLogDir: '/data/webapps/logs',
      startShServices: [
        { name: 'biz-srv', jar: 'biz.jar', port: 8081, env: 'env.biz', mode: 'managed', args: '', localProjectDir: repoBiz, localModule: 'server' },
        { name: 'sdk-srv', jar: 'sdk.jar', port: 8082, env: 'env.sdk', mode: 'managed', args: '', localProjectDir: repoSdk, localModule: '' },
      ],
    },
  };

  const migrated = migrateLegacyConfigs({
    currentConfig: baseConfig,
    currentWorkflowPrefs: basePrefs,
    bugpilotRaw,
    deployRaw,
    decryptSecret: (val) => (val === 'enc:v1:FAKE_CIPHER' ? 'decrypted_pw' : 'decrypted_db'),
  });

  assert.equal(migrated.summary.importedServers, 1);
  assert.equal(migrated.summary.importedServices, 2);
  assert.equal(migrated.summary.importedSources, 1);
  assert.equal(migrated.summary.importedEnvironments, 1);
  assert.equal(migrated.summary.importedTemplates, 1);
  assert.equal(migrated.summary.importedRoleEntries, 1);
  assert.equal(migrated.summary.importedRules, 1);

  assert.equal(migrated.config.sources[0].password, 'decrypted_pw');
  assert.equal(migrated.config.sources[0].shareCredentialsWithAgent, false);
  assert.equal(migrated.config.rules[0].primaryServiceId, 'svc-mig-biz-srv');
  assert.deepEqual(migrated.config.rules[0].relatedServiceIds, ['svc-mig-sdk-srv']);
  assert.equal(migrated.workflowPrefs.preferWebResolveBySource['src-zt-1'], true);
  assert.deepEqual(migrated.config.services[0].envProfileIds, ['env-biz']);
});

// ============================================================================
// 6. End-to-End Local MCP Server + agenti-mcp.mjs stdio Bridge & Approval Token Lifecycle
// ============================================================================
function spawnMcpBridge(env, framing = 'ndjson') {
  const bridgePath = path.join(repoRoot, 'mcp-bridge', 'agenti-mcp.mjs');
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

test('End-to-end AgentiMcpServer + agenti-mcp.mjs stdio bridge: auth, 19 tools, waiting_approval -> token -> single-use anti-replay & stopped refusal', async () => {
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
    assert.equal(initResp.result.serverInfo.name, 'agenti');

    const listResp = await client.request('tools/list');
    assert.equal(listResp.result.tools.length, 19);
    assert.equal(AGENTI_MCP_TOOLS.length, 19);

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
    assert.match(stoppedResp.error.message, /Agenti 未运行/);
    await stoppedClient.close();
  } finally {
    await mcpServer.stop().catch(() => undefined);
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
