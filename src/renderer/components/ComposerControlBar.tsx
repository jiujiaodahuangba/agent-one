import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  Cpu,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Search,
  Sparkles,
} from 'lucide-react';
import type {
  AgentConfig,
  AgentHealthStatus,
  AgentOptionItem,
  DispatchMode,
  ServiceAsset,
} from '../../shared/types';

function stripParens(raw: string): string {
  const cleaned = raw.trim().replace(/\s*\([^)]*\)\s*$/, '').trim();
  return cleaned || raw.trim();
}

function formatEffortShort(effort?: AgentConfig['reasoningEffort']): string {
  if (!effort) return '';
  if (effort === 'low') return 'Low';
  if (effort === 'medium') return 'Med';
  if (effort === 'high') return 'High';
  if (effort === 'xhigh') return 'XHigh';
  return effort;
}

function formatModeLabel(mode: DispatchMode): string {
  if (mode === 'current-branch-fix') return '当前分支';
  if (mode === 'analyze-only') return '仅分析';
  return 'Worktree';
}

function splitOptionLabel(item: AgentOptionItem): { title: string; subtitle?: string } {
  const match = item.label.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
  if (match && match[1].trim()) {
    return { title: match[1].trim(), subtitle: match[2].trim() };
  }
  return {
    title: item.label,
    subtitle: item.value && item.value !== item.label ? item.value : undefined,
  };
}

type PopoverKind = 'agent' | 'model' | 'context' | null;

const MODE_OPTIONS: ReadonlyArray<{ value: DispatchMode; label: string; desc: string }> = [
  { value: 'worktree-fix', label: 'Worktree', desc: '隔离分支修改，不污染当前工作区' },
  { value: 'current-branch-fix', label: '当前分支', desc: '直接在当前检出分支上修改代码' },
  { value: 'analyze-only', label: '仅分析', desc: '只读排查定位根因与方案' },
];

const EFFORT_OPTIONS: ReadonlyArray<{ value: '' | NonNullable<AgentConfig['reasoningEffort']>; label: string }> = [
  { value: '', label: '默认' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Med' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
];

function ComposerPopover({
  triggerRef,
  onClose,
  minWidth = 270,
  children,
}: {
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  minWidth?: number;
  children: React.ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<React.CSSProperties>({
    position: 'fixed',
    visibility: 'hidden',
    minWidth,
  });

  useLayoutEffect(() => {
    const updatePosition = () => {
      const btn = triggerRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const spaceBelow = vh - rect.bottom - 12;
      const spaceAbove = rect.top - 12;
      const openUp = spaceBelow < 320 && spaceAbove > spaceBelow;
      const maxWidth = Math.min(360, vw - 24);
      const effectiveWidth = Math.min(minWidth, maxWidth);
      const left = Math.max(12, Math.min(rect.left, vw - effectiveWidth - 12));

      setCoords({
        position: 'fixed',
        left,
        minWidth: effectiveWidth,
        maxWidth,
        ...(openUp
          ? { bottom: vh - rect.top + 7, maxHeight: Math.max(180, Math.min(420, spaceAbove)) }
          : { top: rect.bottom + 7, maxHeight: Math.max(180, Math.min(420, spaceBelow)) }),
        visibility: 'visible',
      });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [triggerRef, minWidth]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose, triggerRef]);

  return createPortal(
    <div
      ref={panelRef}
      className="composer-popover"
      style={coords}
      role="menu"
    >
      {children}
    </div>,
    document.body,
  );
}

export function ComposerControlBar({
  agents,
  agentHealthMap,
  agentId,
  t3Provider,
  model,
  effort,
  mode,
  onAgentChange,
  onT3ProviderChange,
  onModelChange,
  onEffortChange,
  onModeChange,
  workspace,
}: {
  agents: AgentConfig[];
  agentHealthMap: Record<string, AgentHealthStatus>;
  agentId: string;
  t3Provider: string;
  model: string;
  effort: AgentConfig['reasoningEffort'];
  mode: DispatchMode;
  onAgentChange: (nextAgentId: string) => void;
  onT3ProviderChange: (nextProvider: string) => void;
  onModelChange: (nextModel: string) => void;
  onEffortChange: (nextEffort: AgentConfig['reasoningEffort']) => void;
  onModeChange: (nextMode: DispatchMode) => void;
  workspace?: {
    services: ServiceAsset[];
    selectedServiceId: string;
    customRepoPath: string;
    onSelectService: (serviceId: string) => void;
    onPickFolder: () => Promise<void>;
  };
}) {
  const [openMenu, setOpenMenu] = useState<PopoverKind>(null);
  const [modelQuery, setModelQuery] = useState('');
  const [serviceQuery, setServiceQuery] = useState('');

  const agentBtnRef = useRef<HTMLButtonElement | null>(null);
  const modelBtnRef = useRef<HTMLButtonElement | null>(null);
  const contextBtnRef = useRef<HTMLButtonElement | null>(null);

  const selectedAgent = useMemo(
    () => agents.find((a) => a.id === agentId) || agents[0] || null,
    [agents, agentId],
  );
  const selectedHealth = selectedAgent ? agentHealthMap[selectedAgent.id] : undefined;
  const detectedProviders = selectedHealth?.detectedProviders || [];
  const detectedModels = selectedHealth?.detectedModels || [];

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    if (!q) return detectedModels;
    return detectedModels.filter(
      (m) => m.label.toLowerCase().includes(q) || m.value.toLowerCase().includes(q),
    );
  }, [detectedModels, modelQuery]);

  const filteredServices = useMemo(() => {
    if (!workspace) return [];
    const q = serviceQuery.trim().toLowerCase();
    if (!q) return workspace.services;
    return workspace.services.filter(
      (s) =>
        (s.displayName || s.name).toLowerCase().includes(q) ||
        s.stack.toLowerCase().includes(q) ||
        (s.build.repoPath || '').toLowerCase().includes(q),
    );
  }, [workspace, serviceQuery]);

  const activeProviderShort = useMemo(() => {
    if (selectedAgent?.kind !== 't3' || !t3Provider) return '';
    const match = detectedProviders.find((p) => p.value === t3Provider);
    return match ? stripParens(match.label) : t3Provider;
  }, [selectedAgent, t3Provider, detectedProviders]);

  const activeModelShort = useMemo(() => {
    if (!model) return '默认模型';
    const match = detectedModels.find((m) => m.value === model);
    return match ? stripParens(match.label) : model;
  }, [model, detectedModels]);

  const effortShort = formatEffortShort(effort);
  const agentTriggerText = activeProviderShort
    ? `${selectedAgent?.name || '执行器'} · ${activeProviderShort}`
    : selectedAgent?.name || '执行器';
  const modelTriggerText = effortShort ? `${activeModelShort} · ${effortShort}` : activeModelShort;

  const activeWorkspaceShort = useMemo(() => {
    if (!workspace) return '';
    if (workspace.selectedServiceId) {
      const svc = workspace.services.find((s) => s.id === workspace.selectedServiceId);
      if (svc) return svc.displayName || svc.name;
    }
    if (workspace.customRepoPath) {
      return workspace.customRepoPath.split(/[\\/]/).filter(Boolean).pop() || '已选目录';
    }
    return workspace.services.length > 0 ? '自动工作区' : '默认目录';
  }, [workspace]);

  const contextTriggerText = workspace
    ? `${activeWorkspaceShort} · ${formatModeLabel(mode)}`
    : formatModeLabel(mode);

  const hasCustomModelOption =
    Boolean(model) && !detectedModels.some((m) => m.value === model);

  const toggleMenu = (kind: Exclude<PopoverKind, null>) => {
    setOpenMenu((prev) => {
      if (prev === kind) return null;
      setModelQuery('');
      setServiceQuery('');
      return kind;
    });
  };

  return (
    <div className="composer-controls">
      {/* Chip 1: Engine & Provider */}
      <div className="composer-chip-anchor">
        <button
          ref={agentBtnRef}
          type="button"
          className={`composer-chip ${openMenu === 'agent' ? 'active' : ''}`}
          title={agentTriggerText}
          onClick={() => toggleMenu('agent')}
        >
          <Cpu size={12} className="composer-chip-icon" />
          <span className="composer-chip-label">{agentTriggerText}</span>
          <ChevronDown size={11} className="composer-chip-caret" />
        </button>

        {openMenu === 'agent' && (
          <ComposerPopover triggerRef={agentBtnRef} onClose={() => setOpenMenu(null)} minWidth={286}>
            <div className="composer-popover-section">
              <div className="composer-popover-heading">执行引擎</div>
              {agents.map((a) => {
                const avail = agentHealthMap[a.id]?.available;
                const active = a.id === agentId;
                return (
                  <button
                    key={a.id}
                    type="button"
                    className={`composer-popover-item ${active ? 'active' : ''}`}
                    onClick={() => {
                      onAgentChange(a.id);
                      if (a.kind !== 't3') setOpenMenu(null);
                    }}
                  >
                    <span
                      className={`status-dot-inline ${
                        avail === true ? 'ok' : avail === false ? 'warn' : 'off'
                      }`}
                      style={{ marginRight: 0, flexShrink: 0 }}
                    />
                    <div className="composer-popover-item-copy">
                      <span className="composer-popover-item-title">{a.name}</span>
                      <span className="composer-popover-item-sub">
                        {a.kind}
                        {avail === false ? ' · 不可用' : ''}
                      </span>
                    </div>
                    {active && <Check size={13} className="composer-popover-check" />}
                  </button>
                );
              })}
            </div>

            {selectedAgent?.kind === 't3' && detectedProviders.length > 0 && (
              <div className="composer-popover-section has-divider">
                <div className="composer-popover-heading">T3 Provider 实例</div>
                <button
                  type="button"
                  className={`composer-popover-item ${!t3Provider ? 'active' : ''}`}
                  onClick={() => {
                    onT3ProviderChange('');
                    setOpenMenu(null);
                  }}
                >
                  <div className="composer-popover-item-copy">
                    <span className="composer-popover-item-title">T3 默认实例</span>
                    <span className="composer-popover-item-sub">沿用 T3 Code 当前默认配置</span>
                  </div>
                  {!t3Provider && <Check size={13} className="composer-popover-check" />}
                </button>
                {detectedProviders.map((p) => {
                  const disabled = p.label.includes('[T3中已禁用]');
                  const active = t3Provider === p.value;
                  const parsed = splitOptionLabel(p);
                  return (
                    <button
                      key={p.value}
                      type="button"
                      disabled={disabled}
                      className={`composer-popover-item ${active ? 'active' : ''}`}
                      onClick={() => {
                        onT3ProviderChange(p.value);
                        setOpenMenu(null);
                      }}
                    >
                      <div className="composer-popover-item-copy">
                        <span className="composer-popover-item-title">{parsed.title}</span>
                        {parsed.subtitle && (
                          <span className="composer-popover-item-sub mono">{parsed.subtitle}</span>
                        )}
                      </div>
                      {active && <Check size={13} className="composer-popover-check" />}
                    </button>
                  );
                })}
              </div>
            )}
          </ComposerPopover>
        )}
      </div>

      {/* Chip 2: Model & Reasoning Effort */}
      <div className="composer-chip-anchor">
        <button
          ref={modelBtnRef}
          type="button"
          className={`composer-chip ${openMenu === 'model' ? 'active' : ''}`}
          title={modelTriggerText}
          onClick={() => toggleMenu('model')}
        >
          <Sparkles size={12} className="composer-chip-icon" />
          <span className="composer-chip-label">{modelTriggerText}</span>
          <ChevronDown size={11} className="composer-chip-caret" />
        </button>

        {openMenu === 'model' && (
          <ComposerPopover triggerRef={modelBtnRef} onClose={() => setOpenMenu(null)} minWidth={310}>
            <div className="composer-popover-section">
              <div className="composer-popover-heading">推理强度</div>
              <div className="composer-popover-seg">
                {EFFORT_OPTIONS.map((opt) => (
                  <button
                    key={opt.value || 'default'}
                    type="button"
                    className={`composer-popover-seg-btn ${(effort || '') === opt.value ? 'active' : ''}`}
                    onClick={() => onEffortChange(opt.value as AgentConfig['reasoningEffort'])}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="composer-popover-section has-divider">
              <div className="composer-popover-heading">
                模型 {selectedHealth?.loadingModels ? '· 探测中...' : ''}
              </div>
              {detectedModels.length > 7 && (
                <div className="composer-popover-search">
                  <Search size={12} />
                  <input
                    className="input input-sm"
                    placeholder="筛选模型名称或 ID..."
                    value={modelQuery}
                    onChange={(e) => setModelQuery(e.target.value)}
                  />
                </div>
              )}
              <div className="composer-popover-scroll">
                {!modelQuery.trim() && (
                  <button
                    type="button"
                    className={`composer-popover-item ${!model ? 'active' : ''}`}
                    onClick={() => {
                      onModelChange('');
                      setOpenMenu(null);
                    }}
                  >
                    <div className="composer-popover-item-copy">
                      <span className="composer-popover-item-title">默认模型</span>
                      {selectedHealth?.defaultModelHint && (
                        <span className="composer-popover-item-sub mono">
                          {selectedHealth.defaultModelHint}
                        </span>
                      )}
                    </div>
                    {!model && <Check size={13} className="composer-popover-check" />}
                  </button>
                )}
                {hasCustomModelOption && (
                  <button
                    type="button"
                    className="composer-popover-item active"
                    onClick={() => setOpenMenu(null)}
                  >
                    <div className="composer-popover-item-copy">
                      <span className="composer-popover-item-title">{model}</span>
                      <span className="composer-popover-item-sub">当前已保存</span>
                    </div>
                    <Check size={13} className="composer-popover-check" />
                  </button>
                )}
                {filteredModels.map((m) => {
                  const active = model === m.value;
                  const parsed = splitOptionLabel(m);
                  return (
                    <button
                      key={m.value}
                      type="button"
                      className={`composer-popover-item ${active ? 'active' : ''}`}
                      onClick={() => {
                        onModelChange(m.value);
                        setOpenMenu(null);
                      }}
                    >
                      <div className="composer-popover-item-copy">
                        <span className="composer-popover-item-title">{parsed.title}</span>
                        {parsed.subtitle && (
                          <span className="composer-popover-item-sub mono">{parsed.subtitle}</span>
                        )}
                      </div>
                      {active && <Check size={13} className="composer-popover-check" />}
                    </button>
                  );
                })}
                {filteredModels.length === 0 && modelQuery.trim() && (
                  <div className="composer-popover-empty">未找到匹配模型</div>
                )}
              </div>
            </div>
          </ComposerPopover>
        )}
      </div>

      {/* Chip 3: Workspace + Mode (Home) or Mode only (Thread) */}
      <div className="composer-chip-anchor">
        <button
          ref={contextBtnRef}
          type="button"
          className={`composer-chip ${openMenu === 'context' ? 'active' : ''}`}
          title={workspace?.customRepoPath || contextTriggerText}
          onClick={() => toggleMenu('context')}
        >
          {workspace ? (
            <FolderGit2 size={12} className="composer-chip-icon" />
          ) : (
            <GitBranch size={12} className="composer-chip-icon" />
          )}
          <span className="composer-chip-label">{contextTriggerText}</span>
          <ChevronDown size={11} className="composer-chip-caret" />
        </button>

        {openMenu === 'context' && (
          <ComposerPopover
            triggerRef={contextBtnRef}
            onClose={() => setOpenMenu(null)}
            minWidth={workspace ? 304 : 252}
          >
            <div className="composer-popover-section">
              <div className="composer-popover-heading">执行模式</div>
              {workspace ? (
                <div className="composer-popover-seg is-3">
                  {MODE_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`composer-popover-seg-btn ${mode === opt.value ? 'active' : ''}`}
                      title={opt.desc}
                      onClick={() => onModeChange(opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              ) : (
                MODE_OPTIONS.map((opt) => {
                  const active = mode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className={`composer-popover-item ${active ? 'active' : ''}`}
                      onClick={() => {
                        onModeChange(opt.value);
                        setOpenMenu(null);
                      }}
                    >
                      <div className="composer-popover-item-copy">
                        <span className="composer-popover-item-title">{opt.label}</span>
                        <span className="composer-popover-item-sub">{opt.desc}</span>
                      </div>
                      {active && <Check size={13} className="composer-popover-check" />}
                    </button>
                  );
                })
              )}
            </div>

            {workspace && (
              <div className="composer-popover-section has-divider">
                <div className="composer-popover-heading-row">
                  <span className="composer-popover-heading">聚焦工作目录</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    style={{ height: 22, padding: '0 7px', fontSize: 11 }}
                    onClick={() => {
                      setOpenMenu(null);
                      void workspace.onPickFolder();
                    }}
                  >
                    <FolderOpen size={11} /> 选择目录...
                  </button>
                </div>

                {workspace.services.length > 7 && (
                  <div className="composer-popover-search">
                    <Search size={12} />
                    <input
                      className="input input-sm"
                      placeholder="筛选服务或仓库..."
                      value={serviceQuery}
                      onChange={(e) => setServiceQuery(e.target.value)}
                    />
                  </div>
                )}

                <div className="composer-popover-scroll">
                  <button
                    type="button"
                    className={`composer-popover-item ${!workspace.selectedServiceId && !workspace.customRepoPath ? 'active' : ''}`}
                    onClick={() => {
                      workspace.onSelectService('');
                      setOpenMenu(null);
                    }}
                  >
                    <div className="composer-popover-item-copy">
                      <span className="composer-popover-item-title">
                        {workspace.services.length > 0 ? '自动工作区' : '默认目录'}
                      </span>
                      <span className="composer-popover-item-sub">由 Agent 根据指令自动匹配项目</span>
                    </div>
                    {!workspace.selectedServiceId && !workspace.customRepoPath && (
                      <Check size={13} className="composer-popover-check" />
                    )}
                  </button>

                  {workspace.customRepoPath && !workspace.selectedServiceId && (
                    <button
                      type="button"
                      className="composer-popover-item active"
                      onClick={() => setOpenMenu(null)}
                    >
                      <div className="composer-popover-item-copy">
                        <span className="composer-popover-item-title">
                          {workspace.customRepoPath.split(/[\\/]/).filter(Boolean).pop() || '已选目录'}
                        </span>
                        <span className="composer-popover-item-sub mono">{workspace.customRepoPath}</span>
                      </div>
                      <Check size={13} className="composer-popover-check" />
                    </button>
                  )}

                  {filteredServices.map((s) => {
                    const active = workspace.selectedServiceId === s.id;
                    return (
                      <button
                        key={s.id}
                        type="button"
                        className={`composer-popover-item ${active ? 'active' : ''}`}
                        onClick={() => {
                          workspace.onSelectService(s.id);
                          setOpenMenu(null);
                        }}
                      >
                        <div className="composer-popover-item-copy">
                          <span className="composer-popover-item-title">
                            {s.displayName || s.name}
                          </span>
                          <span className="composer-popover-item-sub mono">
                            {s.stack}
                            {s.build.repoPath ? ` · ${s.build.repoPath}` : ''}
                          </span>
                        </div>
                        {active && <Check size={13} className="composer-popover-check" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </ComposerPopover>
        )}
      </div>
    </div>
  );
}
