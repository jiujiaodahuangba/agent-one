import type { IssueSourceConfig } from './types';

export function parseSourceFromUrl(rawUrl: string): IssueSourceConfig | null {
  const input = (rawUrl || '').trim();
  if (!input) return null;

  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.replace(/\/+$/, '');
  const id = `src-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;

  if (host === 'github.com') {
    const segs = pathname.split('/').filter(Boolean);
    if (segs.length >= 2) {
      const repo = `${segs[0]}/${segs[1].replace(/\.git$/i, '')}`;
      return {
        id,
        name: repo,
        kind: 'github',
        enabled: true,
        githubRepo: repo,
        githubToken: '',
      };
    }
  }

  if (host.includes('gitlab') || /\/-\/issues/i.test(pathname)) {
    const cleanPath = pathname.split('/-/')[0].replace(/^\/+|\/+$/g, '');
    if (cleanPath && cleanPath.includes('/')) {
      return {
        id,
        name: cleanPath,
        kind: 'gitlab',
        enabled: true,
        gitlabUrl: parsed.origin,
        gitlabProjectId: cleanPath,
        gitlabToken: '',
      };
    }
  }

  const bugBrowse = pathname.match(/^(.*?)\/(?:index\.php\/)?bug-browse-(\d+)/i);
  const productMatch = pathname.match(/^(.*?)\/(?:index\.php\/)?product-[^-]+-(\d+)/i);
  const execOrProjMatch = pathname.match(
    /^(.*?)\/(?:index\.php\/)?(?:execution-bug|project-bug|bug-view|my-work-bug|my-bug)(?:-(\d+))?/i,
  );
  if (bugBrowse || productMatch || execOrProjMatch || /zentao|bug-browse|my-work-bug|my-bug/i.test(input)) {
    const prefix = (bugBrowse?.[1] || productMatch?.[1] || execOrProjMatch?.[1] || '').replace(/\/+$/, '');
    const productId = bugBrowse?.[2]
      ? Number(bugBrowse[2])
      : productMatch?.[2]
        ? Number(productMatch[2])
        : null;
    const webBaseUrl = `${parsed.origin}${prefix}`;
    return {
      id,
      name: productId ? `禅道产品 #${productId}` : '禅道全部产品',
      kind: 'zentao',
      enabled: true,
      baseUrl: `${webBaseUrl}/api.php/v1`,
      webBaseUrl,
      account: '',
      password: '',
      productId,
      onlyAssignedToMe: /assigntome/i.test(input),
    };
  }

  return null;
}
