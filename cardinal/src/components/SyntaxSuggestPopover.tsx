import React, { useEffect, useRef } from 'react';
import type { SyntaxSuggestion } from '../types/velo';

export type SyntaxSuggestPopoverProps = {
  open: boolean;
  suggestions: readonly SyntaxSuggestion[];
  activeIndex: number;
  onHoverIndex?: (index: number) => void;
  onSelect: (suggestion: SyntaxSuggestion) => void;
  onClose?: () => void;
};

const CATEGORY_LABELS: Record<SyntaxSuggestion['category'], string> = {
  type: '类型',
  meta: '属性',
  path: '路径',
  logic: '逻辑',
};

export function SyntaxSuggestPopover({
  open,
  suggestions,
  activeIndex,
  onHoverIndex,
  onSelect,
  onClose,
}: SyntaxSuggestPopoverProps): React.JSX.Element | null {
  const listRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const el = itemRefs.current[activeIndex];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [open, activeIndex]);

  if (!open || suggestions.length === 0) {
    return null;
  }

  return (
    <div
      className="velo-suggest-popover"
      role="listbox"
      aria-label="搜索语法建议"
      onMouseDown={(e) => {
        // Keep focus inside the search input when clicking suggestions.
        e.preventDefault();
      }}
    >
      <div className="velo-suggest-header">
        <span className="velo-suggest-header__title">Everything 搜索语法</span>
        <div className="velo-suggest-header__hints">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> 选择
          </span>
          <span>
            <kbd>Tab</kbd> 插入
          </span>
          {onClose ? (
            <button
              type="button"
              className="velo-suggest-close"
              onClick={onClose}
              aria-label="关闭语法建议"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          ) : null}
        </div>
      </div>

      <div ref={listRef} className="velo-suggest-list">
        {suggestions.map((item, index) => {
          const isActive = index === activeIndex;
          return (
            <button
              key={item.id}
              ref={(el) => {
                itemRefs.current[index] = el;
              }}
              type="button"
              role="option"
              aria-selected={isActive}
              className={`velo-suggest-item${isActive ? ' is-active' : ''}`}
              onMouseEnter={() => onHoverIndex?.(index)}
              onClick={() => onSelect(item)}
            >
              <span className="velo-suggest-item__token">{item.token}</span>
              <span className="velo-suggest-item__meta">
                <span className="velo-suggest-item__title">
                  {item.titleZh}
                  <span className="velo-suggest-item__en">{item.titleEn}</span>
                </span>
                <span className="velo-suggest-item__desc">{item.description}</span>
              </span>
              <span className="velo-suggest-item__right">
                <code className="velo-suggest-item__example">{item.example}</code>
                <span className={`velo-suggest-badge velo-suggest-badge--${item.category}`}>
                  {CATEGORY_LABELS[item.category]}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
