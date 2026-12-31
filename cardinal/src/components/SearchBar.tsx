import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, FocusEventHandler } from 'react';
import { hasModifierKey } from '../utils/keyboard';
import { SyntaxSuggestPopover } from './SyntaxSuggestPopover';
import { applySyntaxSuggestion, getSyntaxSuggestions } from '../utils/veloQueryFilters';
import type { SyntaxSuggestion } from '../types/velo';

const MACOS_FOLDER_ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAIKADAAQAAAABAAAAIAAAAACshmLzAAADGUlEQVRYCe1XsW4TQRCdPZ9tEsuxiEmTABIFSijpKKClooiEhNKAlJJIFBRUfAEVEgW/QEoKkCiQKEAUNDRE0EBQFKBACbIT49z57pb39rx3Z0exneSiUGSsOe/tzs68ndmZ3RM5oWP2gMrYd9Eud7mQ6e9vRujwutzpH9zvuwVA47W7r78/Gps4fdsRXRqgKPK9ztsn16YWIPMH7IP1APmBQxZA7c7L1celanWR0lpraLRD6XzFXqWkgDGtvW/NlU/3l5euf4BEmEoNbFHOei+gpLVy7uarX18dkaJWWiKshyD6icYddLsQdAuOFCDr4KfYOYwgEumo7W01l5/Nzz2AeAMc0PWk8a22V6SBvVYfixExjAJ2AQ/+GwBDIkC9Xe+NSbGyeGP5i/tiYe4edDYsgMJ2G6FUWNoIZFesdKx46BSoJVACJpDIcW9hzkNwAkC1PWxo2tejgRhqtE+AoC1gtJht4xSxHpC/vi9n6xNyabouk9US4mu3R5+mA76G2FObW758/rkh65vb1GJSPQFQr47LlYvTRn0A4c6o+3pEQIxurVI2Nt6srHOWWWECYHbmjHgB0g87e9hGHNFmj5gK4xRmGGZnJuV9dzQBMHaqJF4YLxuiGI6B9Gg54AuzgKSERVSEtiwlALBsAUhTaLSOBa3QYf9tTbFpntWXAAgiFCYESkX5br6sMeNVhFgyC0wARPS+sT1CVevVuv+3jIkEQIj6q1S+rt8LmQ0Jx3sAAMFec/Ltz5wzPQCO1QORSZGjKcO73ZeG+j/yQBggCwfdxHav46A92qRcPDvxgOnToSlER3UiosjEF500AmkWBPSAOd/hBQdFIe9jmSlOtXhoXrm6ZD0Qtdo7UnZdhAGCuG4pVqu89iRU8ZCTEB6Aq73AXAfRm9aBnUajuVafqJw3wFiSc64Jpvh0S3Cj2VqDnR3aspWnjvaFy0/fPa+UyjPFYl5Lp4mUOp1IWr734+PS1Xn0roI3LACejwQxBa6BmQ4cs+NoHooYdDJPHN6Gf4M3wH7WAEHYL6M8jUOtIQvCfhfwg+aE5B+lBx09YnlGKQAAAABJRU5ErkJggg==';

type SearchBarProps = {
  inputRef: React.RefObject<HTMLInputElement>;
  placeholder: string;
  ariaLabel: string;
  value: string;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  directoryScopeEnabled: boolean;
  directoryScopeOpen: boolean;
  directoryScopeLabel: string;
  directoryPlaceholder: string;
  directoryValue: string;
  onToggleDirectoryScope: () => void;
  onDirectoryChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onDirectoryKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  caseSensitive: boolean;
  onToggleCaseSensitive: (event: ChangeEvent<HTMLInputElement>) => void;
  caseSensitiveLabel: string;
  onFocus: FocusEventHandler<HTMLInputElement>;
  onBlur: FocusEventHandler<HTMLInputElement>;
  syntaxSuggestionsEnabled?: boolean;
  onApplyQueryValue?: (nextValue: string) => void;
  onOpenCommandPalette?: () => void;
  searchMode?: 'fast' | 'ai';
  onSearchModeChange?: (mode: 'fast' | 'ai') => void;
  showAiModeToggle?: boolean;
};

const isCollapsedAtStart = (input: HTMLInputElement): boolean =>
  input.selectionStart === 0 && input.selectionEnd === 0;

const isCollapsedAtEnd = (input: HTMLInputElement): boolean => {
  const end = input.value.length;
  return input.selectionStart === end && input.selectionEnd === end;
};

function shouldAutoShowSuggestions(value: string, cursorPos: number): boolean {
  const before = value.slice(0, cursorPos);
  const tokenMatch = before.match(/([^\s]+)$/);
  if (!tokenMatch) return false;
  const token = tokenMatch[1].toLowerCase();
  // Auto-open when user starts typing a known operator prefix with `:` (e.g. `ext:`, `dm:`, `size:`)
  if (token.includes(':')) {
    return true;
  }
  return false;
}

export function SearchBar({
  inputRef,
  placeholder,
  ariaLabel,
  value,
  onChange,
  onKeyDown,
  directoryScopeEnabled,
  directoryScopeOpen,
  directoryScopeLabel,
  directoryPlaceholder,
  directoryValue,
  onToggleDirectoryScope,
  onDirectoryChange,
  onDirectoryKeyDown,
  caseSensitive,
  onToggleCaseSensitive,
  caseSensitiveLabel,
  onFocus,
  onBlur,
  syntaxSuggestionsEnabled = false,
  onApplyQueryValue,
  onOpenCommandPalette,
  searchMode = 'fast',
  onSearchModeChange,
  showAiModeToggle = false,
}: SearchBarProps): React.JSX.Element {
  const directoryInputRef = useRef<HTMLInputElement | null>(null);
  const [cursorPos, setCursorPos] = useState<number>(value.length);
  const [manualSuggestOpen, setManualSuggestOpen] = useState(false);
  const [autoSuggestDismissed, setAutoSuggestDismissed] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [activeSuggestIndex, setActiveSuggestIndex] = useState(0);

  useEffect(() => {
    if (directoryScopeOpen) {
      directoryInputRef.current?.focus();
    }
  }, [directoryScopeOpen]);

  const effectiveCursorPos = Math.min(cursorPos, value.length);

  const suggestions = useMemo(() => {
    if (!syntaxSuggestionsEnabled || !onApplyQueryValue) {
      return [];
    }
    return getSyntaxSuggestions(value, effectiveCursorPos);
  }, [effectiveCursorPos, onApplyQueryValue, syntaxSuggestionsEnabled, value]);

  const isSuggestOpen =
    syntaxSuggestionsEnabled &&
    Boolean(onApplyQueryValue) &&
    suggestions.length > 0 &&
    (manualSuggestOpen ||
      (inputFocused && !autoSuggestDismissed && shouldAutoShowSuggestions(value, effectiveCursorPos)));

  useEffect(() => {
    setActiveSuggestIndex(0);
  }, [suggestions.length, value]);

  const handleSelectSuggestion = useCallback(
    (suggestion: SyntaxSuggestion) => {
      if (!onApplyQueryValue) return;
      const input = inputRef.current;
      const pos = input?.selectionStart ?? value.length;
      const applied = applySyntaxSuggestion(value, pos, suggestion.insertText);
      onApplyQueryValue(applied.nextQuery);
      setCursorPos(applied.nextCursorPos);
      setManualSuggestOpen(false);
      setAutoSuggestDismissed(true);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(applied.nextCursorPos, applied.nextCursorPos);
      });
    },
    [inputRef, onApplyQueryValue, value],
  );

  const handleInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      if (syntaxSuggestionsEnabled) {
        setCursorPos(event.target.selectionStart ?? event.target.value.length);
        setAutoSuggestDismissed(false);
      }
      onChange(event);
    },
    [onChange, syntaxSuggestionsEnabled],
  );

  const handleInputFocus = useCallback<FocusEventHandler<HTMLInputElement>>(
    (event) => {
      if (syntaxSuggestionsEnabled) {
        setInputFocused(true);
        setCursorPos(event.target.selectionStart ?? event.target.value.length);
      }
      onFocus(event);
    },
    [onFocus, syntaxSuggestionsEnabled],
  );

  const handleInputBlur = useCallback<FocusEventHandler<HTMLInputElement>>(
    (event) => {
      if (syntaxSuggestionsEnabled) {
        setInputFocused(false);
        setManualSuggestOpen(false);
      }
      onBlur(event);
    },
    [onBlur, syntaxSuggestionsEnabled],
  );

  const handleQueryKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (isSuggestOpen) {
        if (event.key === 'ArrowDown' && !hasModifierKey(event)) {
          event.preventDefault();
          setActiveSuggestIndex((prev) => (prev + 1) % suggestions.length);
          return;
        }
        if (event.key === 'ArrowUp' && !hasModifierKey(event)) {
          event.preventDefault();
          setActiveSuggestIndex((prev) => (prev - 1 + suggestions.length) % suggestions.length);
          return;
        }
        if (event.key === 'Tab' && !hasModifierKey(event)) {
          event.preventDefault();
          const target = suggestions[activeSuggestIndex] ?? suggestions[0];
          if (target) {
            handleSelectSuggestion(target);
          }
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setManualSuggestOpen(false);
          setAutoSuggestDismissed(true);
          return;
        }
      }

      if (
        directoryScopeEnabled &&
        directoryScopeOpen &&
        event.key === 'ArrowLeft' &&
        !hasModifierKey(event) &&
        isCollapsedAtStart(event.currentTarget)
      ) {
        event.preventDefault();
        const input = directoryInputRef.current;
        input?.focus();
        const end = input?.value.length ?? 0;
        input?.setSelectionRange(end, end);
        return;
      }

      onKeyDown(event);
    },
    [
      activeSuggestIndex,
      directoryScopeEnabled,
      directoryScopeOpen,
      handleSelectSuggestion,
      isSuggestOpen,
      onKeyDown,
      suggestions,
    ],
  );

  const handleDirectoryKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (
        event.key === 'ArrowRight' &&
        !hasModifierKey(event) &&
        isCollapsedAtEnd(event.currentTarget)
      ) {
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.setSelectionRange(0, 0);
        return;
      }

      onDirectoryKeyDown(event);
    },
    [inputRef, onDirectoryKeyDown],
  );

  return (
    <div className="search-container">
      <div className="search-bar">
        {directoryScopeEnabled ? (
          <div className={`directory-scope-segment${directoryScopeOpen ? ' is-open' : ''}`}>
            {directoryScopeOpen ? null : (
              <button
                type="button"
                className="directory-scope-toggle"
                aria-label={directoryScopeLabel}
                aria-pressed="false"
                title={directoryScopeLabel}
                onClick={onToggleDirectoryScope}
              >
                <svg className="directory-scope-chevron" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4 0L12 8l-8 8" />
                </svg>
              </button>
            )}
            <div
              className={`directory-scope-field${directoryScopeOpen ? ' is-open' : ''}`}
              aria-hidden={!directoryScopeOpen}
            >
              {directoryScopeOpen ? (
                <button
                  type="button"
                  className="directory-scope-field-toggle"
                  aria-label={directoryScopeLabel}
                  aria-pressed="true"
                  title={directoryScopeLabel}
                  onClick={onToggleDirectoryScope}
                >
                  <img src={MACOS_FOLDER_ICON} alt="" aria-hidden="true" />
                </button>
              ) : null}
              <input
                ref={directoryInputRef}
                id="directory-scope-input"
                value={directoryValue}
                onChange={onDirectoryChange}
                onKeyDown={handleDirectoryKeyDown}
                placeholder={directoryPlaceholder}
                spellCheck={false}
                autoCorrect="off"
                autoComplete="off"
                autoCapitalize="off"
                aria-label={directoryScopeLabel}
                disabled={!directoryScopeOpen}
                onFocus={onFocus}
                onBlur={onBlur}
              />
            </div>
          </div>
        ) : null}
        <div className="search-segment query-search-segment">
          <input
            id="search-input"
            ref={inputRef}
            value={value}
            onChange={handleInputChange}
            onKeyDown={handleQueryKeyDown}
            onSelect={(e) => setCursorPos(e.currentTarget.selectionStart ?? value.length)}
            placeholder={placeholder}
            aria-label={ariaLabel}
            spellCheck={false}
            autoCorrect="off"
            autoComplete="off"
            autoCapitalize="off"
            onFocus={handleInputFocus}
            onBlur={handleInputBlur}
          />
          {syntaxSuggestionsEnabled && onApplyQueryValue ? (
            <button
              type="button"
              className={`velo-search-inline-btn${manualSuggestOpen ? ' is-active' : ''}`}
              title="搜索语法助手"
              aria-label="搜索语法助手"
              aria-expanded={isSuggestOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setManualSuggestOpen((prev) => !prev);
                setAutoSuggestDismissed(false);
                inputRef.current?.focus();
              }}
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <circle cx="8" cy="8" r="6.25" />
                <path d="M6.2 6.3a1.85 1.85 0 1 1 2.7 1.65c-.55.3-.9.7-.9 1.3" strokeLinecap="round" />
                <circle cx="8" cy="11.6" r="0.65" fill="currentColor" stroke="none" />
              </svg>
            </button>
          ) : null}
        </div>
        <div className="search-segment search-options">
          <label className="search-option" title={caseSensitiveLabel}>
            <input
              type="checkbox"
              checked={caseSensitive}
              onChange={onToggleCaseSensitive}
              aria-label={caseSensitiveLabel}
            />
            <span className="search-option__display" aria-hidden="true">
              Aa
            </span>
            <span className="sr-only">{caseSensitiveLabel}</span>
          </label>
        </div>
        {showAiModeToggle && onSearchModeChange ? (
          <div
            className="search-segment velo-ai-mode-switch"
            role="tablist"
            aria-label="搜索模式切换"
          >
            <button
              type="button"
              role="tab"
              aria-selected={searchMode === 'fast'}
              className={`velo-ai-mode-switch__btn${searchMode === 'fast' ? ' is-active' : ''}`}
              onClick={() => onSearchModeChange('fast')}
              title="极速本地文件名搜索 (9ms)"
            >
              极速文件名
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={searchMode === 'ai'}
              className={`velo-ai-mode-switch__btn${searchMode === 'ai' ? ' is-active' : ''}`}
              onClick={() => onSearchModeChange('ai')}
              title="切换至 AI 多模态语义与以图搜图工作台"
            >
              AI 多模态
            </button>
          </div>
        ) : null}
        {onOpenCommandPalette ? (
          <button
            type="button"
            className="search-segment velo-cmdk-trigger"
            onClick={onOpenCommandPalette}
            title="打开快捷指令面板 (⌘K)"
            aria-label="打开快捷指令面板"
          >
            <kbd>⌘K</kbd>
          </button>
        ) : null}
      </div>
      {isSuggestOpen ? (
        <SyntaxSuggestPopover
          open={isSuggestOpen}
          suggestions={suggestions}
          activeIndex={activeSuggestIndex}
          onHoverIndex={setActiveSuggestIndex}
          onSelect={handleSelectSuggestion}
          onClose={() => {
            setManualSuggestOpen(false);
            setAutoSuggestDismissed(true);
          }}
        />
      ) : null}
    </div>
  );
}
