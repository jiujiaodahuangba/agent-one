import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';
import {
  isDiffLanguage,
  parseUnifiedDiffLines,
  tokenizeCode,
} from '../../shared/codeHighlight';
import {
  detectInlineCodeTarget,
  resolveLocalFilePath,
  safeMarkdownUrlTransform,
} from '../../shared/markdownLinks';

function HighlightedCodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  if (isDiffLanguage(lang, code)) {
    const lines = parseUnifiedDiffLines(code);
    return (
      <div className="code-block-wrap">
        <div className="code-block-head">
          <span>diff</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={handleCopy}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? '已复制' : '复制'}
          </button>
        </div>
        <div className="code-block-pre mono">
          {lines.map((l, idx) => (
            <div key={idx} className={`diff-line-${l.kind}`}>
              {l.text || ' '}
            </div>
          ))}
        </div>
      </div>
    );
  }

  const tokens = tokenizeCode(code, lang);
  return (
    <div className="code-block-wrap">
      <div className="code-block-head">
        <span>{lang || 'code'}</span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={handleCopy}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre className="code-block-pre mono">
        <code>
          {tokens.map((t, i) =>
            t.type === 'plain' ? (
              <React.Fragment key={i}>{t.text}</React.Fragment>
            ) : (
              <span key={i} className={`hl-${t.type}`}>
                {t.text}
              </span>
            ),
          )}
        </code>
      </pre>
    </div>
  );
}

export function MarkdownView({ content, baseDir }: { content: string; baseDir?: string }) {
  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={safeMarkdownUrlTransform}
        components={{
          a: ({ href, children }) => {
            const raw = href || '';
            const local = resolveLocalFilePath(raw, baseDir);
            return (
              <a
                href={raw || '#'}
                onClick={(e) => {
                  e.preventDefault();
                  if (local) {
                    void window.agenti.openPath(local);
                  } else if (/^https?:\/\//i.test(raw)) {
                    void window.agenti.openExternal(raw);
                  }
                }}
              >
                {children}
              </a>
            );
          },
          code: ({ className, children }) => {
            const rawText = String(children || '').replace(/\n$/, '');
            const isBlock = Boolean(className) || rawText.includes('\n');
            if (isBlock) {
              const lang = (className || '').replace(/^language-/, '');
              return <HighlightedCodeBlock code={rawText} lang={lang} />;
            }
            const target = detectInlineCodeTarget(rawText, baseDir);
            if (target.kind === 'url') {
              return (
                <a
                  href={target.url}
                  onClick={(e) => {
                    e.preventDefault();
                    void window.agenti.openExternal(target.url);
                  }}
                >
                  {rawText}
                </a>
              );
            }
            if (target.kind === 'file') {
              return (
                <a
                  href={target.localPath}
                  onClick={(e) => {
                    e.preventDefault();
                    void window.agenti.openPath(target.localPath);
                  }}
                >
                  {rawText}
                </a>
              );
            }
            return <code className="inline-code">{rawText}</code>;
          },
          table: ({ children }) => (
            <div className="md-table-wrap">
              <table>{children}</table>
            </div>
          ),
          pre: ({ children }) => <>{children}</>,
        }}
      >
        {content || ''}
      </ReactMarkdown>
    </div>
  );
}
