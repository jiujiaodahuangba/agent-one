import type {
  IssueHandoffAction,
  IssueUserOption,
  RoleAssigneeEntry,
  WorkflowPreferences,
  WorkflowRoleKey,
} from './types';

export interface WorkflowRolePreset {
  key: WorkflowRoleKey;
  label: string;
  aliases: string[];
  placeholder?: string;
}

export const WORKFLOW_ROLE_PRESETS: WorkflowRolePreset[] = [
  {
    key: 'product',
    label: '产品',
    aliases: ['product', 'pm', 'prd', '产品', '产品经理'],
    placeholder: '例如：需求确认、原型口径与验收标准',
  },
  {
    key: 'frontend',
    label: '前端',
    aliases: ['frontend', 'fe', 'web', 'h5', '前端', '前端开发'],
    placeholder: '例如：Web 管理端、H5 页面展示与交互',
  },
  {
    key: 'backend',
    label: '后端',
    aliases: ['backend', 'be', 'server', 'java', 'api', '后端', '后端开发', '服务端'],
    placeholder: '例如：业务服务端、接口逻辑与数据处理',
  },
  {
    key: 'qa',
    label: '测试',
    aliases: ['qa', 'test', 'tester', '测试', '复测'],
    placeholder: '例如：回归复测、验收确认',
  },
  {
    key: 'mobile',
    label: '移动端',
    aliases: ['mobile', 'app', 'android', 'ios', 'miniapp', '移动端', '小程序', '客户端'],
    placeholder: '例如：Android / iOS / 微信小程序',
  },
  {
    key: 'ops',
    label: '运维',
    aliases: ['ops', 'devops', 'dba', 'sre', '运维', '部署', '数据库'],
    placeholder: '例如：测试/生产环境部署、SQL 变更与中间件',
  },
  {
    key: 'design',
    label: '设计',
    aliases: ['design', 'ui', 'ux', '设计', '视觉'],
    placeholder: '例如：UI 视觉稿与图标资源',
  },
  {
    key: 'other',
    label: '其他',
    aliases: ['other', 'dev', 'colleague', '其他', '同事', '研发'],
    placeholder: '例如：其他跨团队协助事项',
  },
];

export const WORKFLOW_ROLE_LABELS: Record<string, string> = {
  product: '产品',
  frontend: '前端',
  backend: '后端',
  qa: '测试',
  mobile: '移动端',
  ops: '运维',
  design: '设计',
  dev: '研发',
  other: '其他',
};

export function getWorkflowRoleLabel(roleKey: string, customLabel?: string): string {
  const cleanLabel = (customLabel || '').trim();
  if (cleanLabel) return cleanLabel;
  const key = (roleKey || '').trim().toLowerCase();
  return WORKFLOW_ROLE_LABELS[key] || roleKey.trim() || '其他';
}

export function normalizeRoleLookupToken(raw: string): string {
  const cleaned = (raw || '').trim().toLowerCase();
  if (!cleaned) return '';
  for (const preset of WORKFLOW_ROLE_PRESETS) {
    if (preset.key === cleaned || preset.aliases.some((a) => a.toLowerCase() === cleaned)) {
      return preset.key;
    }
  }
  return cleaned;
}

export function matchRoleAssignee<
  T extends { roleKey: string; roleLabel: string },
>(entries: T[] | undefined, query: string): T | undefined {
  if (!entries || entries.length === 0) return undefined;
  const raw = (query || '').trim().toLowerCase();
  if (!raw) return undefined;
  const normalized = normalizeRoleLookupToken(raw);

  const exact = entries.find(
    (e) =>
      e.roleKey.trim().toLowerCase() === raw ||
      e.roleLabel.trim().toLowerCase() === raw ||
      normalizeRoleLookupToken(e.roleKey) === normalized ||
      normalizeRoleLookupToken(e.roleLabel) === normalized,
  );
  if (exact) return exact;

  return entries.find(
    (e) =>
      e.roleLabel.trim().toLowerCase().includes(raw) ||
      e.roleKey.trim().toLowerCase().includes(raw),
  );
}

export function formatCompactContactName(label?: string, fallbackAccount?: string): string {
  const raw = (label || '').trim();
  if (!raw) return (fallbackAccount || '').trim();
  const withoutInitial = raw.replace(/^[A-Za-z]:\s*/, '');
  const withoutParen = withoutInitial.replace(/\s*\([^)]+\)\s*$/, '').trim();
  if (withoutParen) return withoutParen;
  return withoutInitial || (fallbackAccount || '').trim();
}

export interface QuickAssigneeChip {
  value: string;
  fullLabel: string;
  shortName: string;
  badge: string;
  extraTags: string[];
  tooltip: string;
  roleEntryId?: string;
  priority: number;
}

export function buildQuickAssigneeChips(params: {
  action: IssueHandoffAction;
  defaultContact?: IssueUserOption | null;
  qaReporter?: { value: string; label?: string } | null;
  roleAssignees?: RoleAssigneeEntry[];
  recentContacts?: IssueUserOption[];
  maxRecentOnly?: number;
}): QuickAssigneeChip[] {
  const {
    action,
    defaultContact,
    qaReporter,
    roleAssignees = [],
    recentContacts = [],
    maxRecentOnly = 3,
  } = params;

  interface MergedPerson {
    value: string;
    fullLabel: string;
    roleLabels: string[];
    roleKeys: string[];
    roleEntryId?: string;
    responsibility?: string;
    isDefault: boolean;
    isReporter: boolean;
    isRecent: boolean;
    roleOrder: number;
    recentOrder: number;
  }

  const map = new Map<string, MergedPerson>();
  const ensure = (value: string, label?: string): MergedPerson => {
    const cleanVal = value.trim();
    const existing = map.get(cleanVal);
    if (existing) {
      if ((!existing.fullLabel || existing.fullLabel === cleanVal) && label?.trim()) {
        existing.fullLabel = label.trim();
      }
      return existing;
    }
    const created: MergedPerson = {
      value: cleanVal,
      fullLabel: label?.trim() || cleanVal,
      roleLabels: [],
      roleKeys: [],
      isDefault: false,
      isReporter: false,
      isRecent: false,
      roleOrder: Number.MAX_SAFE_INTEGER,
      recentOrder: Number.MAX_SAFE_INTEGER,
    };
    map.set(cleanVal, created);
    return created;
  };

  roleAssignees.forEach((entry, idx) => {
    const val = (entry.value || '').trim();
    if (!val) return;
    const person = ensure(val, entry.label || entry.account || val);
    const rLabel = getWorkflowRoleLabel(entry.roleKey, entry.roleLabel);
    if (!person.roleLabels.includes(rLabel)) person.roleLabels.push(rLabel);
    if (!person.roleKeys.includes(entry.roleKey)) person.roleKeys.push(entry.roleKey);
    if (!person.roleEntryId) person.roleEntryId = entry.id;
    if (!person.responsibility && entry.responsibility?.trim()) {
      person.responsibility = entry.responsibility.trim();
    }
    person.roleOrder = Math.min(person.roleOrder, idx);
  });

  if (defaultContact?.value?.trim()) {
    const person = ensure(defaultContact.value, defaultContact.label || defaultContact.account);
    person.isDefault = true;
  }

  if (qaReporter?.value?.trim()) {
    const person = ensure(qaReporter.value, qaReporter.label);
    person.isReporter = true;
  }

  let recentAdded = 0;
  recentContacts.forEach((r, idx) => {
    const val = (r.value || '').trim();
    if (!val || map.has(val) || recentAdded >= maxRecentOnly) return;
    const person = ensure(val, r.label || r.account || val);
    person.isRecent = true;
    person.recentOrder = idx;
    recentAdded += 1;
  });

  const chips: QuickAssigneeChip[] = [];
  for (const p of map.values()) {
    const hasRole = p.roleLabels.length > 0;
    const isQaRole = p.roleKeys.some((k) => normalizeRoleLookupToken(k) === 'qa');
    const shortName = formatCompactContactName(p.fullLabel, p.value);

    let badge = '';
    const extraTags: string[] = [];
    if (hasRole) {
      badge = p.roleLabels.join('/');
      if (p.isDefault) extraTags.push('默认');
      if (p.isReporter) extraTags.push('提单');
    } else if (p.isDefault) {
      badge = action === 'resolve' ? '默认修复' : '默认指派';
      if (p.isReporter) extraTags.push('提单');
    } else if (p.isReporter) {
      badge = '提单人';
    } else {
      badge = '最近';
    }

    let priority = 100;
    if (action === 'resolve') {
      if (p.isDefault) priority = 0;
      else if (p.isReporter) priority = 1;
      else if (isQaRole) priority = 2 + p.roleOrder * 0.01;
      else if (hasRole) priority = 20 + p.roleOrder;
      else priority = 100 + p.recentOrder;
    } else {
      if (p.isDefault) priority = 0;
      else if (hasRole && !isQaRole) priority = 10 + p.roleOrder;
      else if (isQaRole) priority = 50 + p.roleOrder;
      else if (p.isReporter) priority = 60;
      else priority = 100 + p.recentOrder;
    }

    const identityTitle = extraTags.length > 0 ? `${badge} · ${extraTags.join('/')}` : badge;
    const respSuffix = p.responsibility ? `（${p.responsibility}）` : '';
    chips.push({
      value: p.value,
      fullLabel: p.fullLabel,
      shortName,
      badge,
      extraTags,
      tooltip: `${identityTitle}：${p.fullLabel}${respSuffix}`,
      roleEntryId: p.roleEntryId,
      priority,
    });
  }

  return chips.sort((a, b) => a.priority - b.priority);
}

export function migrateSavedContactsToRoleAssignees(
  prefs: WorkflowPreferences,
  sourceIds: string[],
): boolean {
  const legacy = Array.isArray(prefs.savedContacts) ? prefs.savedContacts : [];
  if (legacy.length === 0 || sourceIds.length === 0) return false;
  if (!prefs.roleAssigneesBySource) {
    prefs.roleAssigneesBySource = {};
  }
  const validSourceSet = new Set(sourceIds);
  for (const contact of legacy) {
    const val = (contact.value || '').trim();
    if (!val) continue;
    const targets = contact.sourceId
      ? validSourceSet.has(contact.sourceId)
        ? [contact.sourceId]
        : []
      : sourceIds;
    const roleKey = contact.role || 'other';
    const roleLabel = getWorkflowRoleLabel(roleKey);
    for (const srcId of targets) {
      const list = prefs.roleAssigneesBySource[srcId] || [];
      if (list.some((r) => r.value === val)) continue;
      list.push({
        id: contact.id || `role-mig-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        roleKey,
        roleLabel,
        value: val,
        account: (contact.account || val).trim(),
        label: (contact.label || val).trim(),
      });
      prefs.roleAssigneesBySource[srcId] = list;
    }
  }
  prefs.savedContacts = [];
  return true;
}
