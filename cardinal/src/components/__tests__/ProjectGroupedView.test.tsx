import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, fireEvent, within } from '@testing-library/react';
import { ProjectGroupedView } from '../ProjectGroupedView';
import type { SearchResultItem } from '../../types/search';
import type { ResolvedProjectInfo } from '../../types/velo';

const sampleItems: SearchResultItem[] = [
  {
    path: '/Users/jason/code/velo/src/App.tsx',
    metadata: { type: 0, size: 4096, mtime: 1700000100, ctime: 1700000000 },
  },
  {
    path: '/Users/jason/code/velo/node_modules/react/index.js',
    metadata: { type: 0, size: 1024, mtime: 1700000050, ctime: 1700000000 },
  },
  {
    path: '/Users/jason/code/velo-wt/src/main.rs',
    metadata: { type: 0, size: 2048, mtime: 1700000200, ctime: 1700000000 },
  },
  {
    path: '/Users/jason/code/velo-wt/target/debug/velo',
    metadata: { type: 0, size: 10240, mtime: 1700000150, ctime: 1700000000 },
  },
  {
    path: '/tmp/random-note.txt',
    metadata: { type: 0, size: 256, mtime: 1700000000, ctime: 1700000000 },
  },
  {
    path: '/Users/jason/code/velo/src/utils/path.ts',
    metadata: { type: 0, size: 512, mtime: 1700000300, ctime: 1700000000 },
  },
];

const sampleProjectMap: Record<string, ResolvedProjectInfo> = {
  '/Users/jason/code/velo/src/App.tsx': {
    path: '/Users/jason/code/velo/src/App.tsx',
    projectName: 'velo',
    repoRoot: '/Users/jason/code/velo',
    gitBranch: 'main',
    isGitRepo: true,
    isWorktree: false,
    isBuildArtifact: false,
  },
  '/Users/jason/code/velo/node_modules/react/index.js': {
    path: '/Users/jason/code/velo/node_modules/react/index.js',
    projectName: 'velo',
    repoRoot: '/Users/jason/code/velo',
    gitBranch: 'main',
    isGitRepo: true,
    isWorktree: false,
    isBuildArtifact: true,
  },
  '/Users/jason/code/velo/src/utils/path.ts': {
    path: '/Users/jason/code/velo/src/utils/path.ts',
    projectName: 'velo',
    repoRoot: '/Users/jason/code/velo',
    gitBranch: 'main',
    isGitRepo: true,
    isWorktree: false,
    isBuildArtifact: false,
  },
  '/Users/jason/code/velo-wt/src/main.rs': {
    path: '/Users/jason/code/velo-wt/src/main.rs',
    projectName: 'velo-wt',
    repoRoot: '/Users/jason/code/velo-wt',
    gitBranch: 'feat/velo-rebrand-v1',
    isGitRepo: true,
    isWorktree: true,
    isBuildArtifact: false,
  },
  '/Users/jason/code/velo-wt/target/debug/velo': {
    path: '/Users/jason/code/velo-wt/target/debug/velo',
    projectName: 'velo-wt',
    repoRoot: '/Users/jason/code/velo-wt',
    gitBranch: 'feat/velo-rebrand-v1',
    isGitRepo: true,
    isWorktree: true,
    isBuildArtifact: false, // path-based fallback (/target/) must still fold it
  },
};

describe('ProjectGroupedView', () => {
  it('groups items by git repoRoot, displays branch and Worktree badges, and keeps 其他文件 last', () => {
    const { container } = render(
      <ProjectGroupedView
        items={sampleItems}
        projectMap={sampleProjectMap}
        selectedIndices={new Set()}
        onSelect={vi.fn()}
        onOpen={vi.fn()}
      />,
    );

    const cards = Array.from(container.querySelectorAll('.velo-project-card'));
    expect(cards).toHaveLength(3);

    // velo (2 source hits) > velo-wt (1 source hit) > 其他文件
    expect(cards[0].getAttribute('data-repo-root')).toBe('/Users/jason/code/velo');
    expect(cards[1].getAttribute('data-repo-root')).toBe('/Users/jason/code/velo-wt');
    expect(cards[2].getAttribute('data-project-key')).toBe('__other__');

    expect(within(cards[0] as HTMLElement).getByText('main')).toBeTruthy();
    expect(within(cards[0] as HTMLElement).queryByText('Worktree')).toBeNull();

    expect(within(cards[1] as HTMLElement).getByText('feat/velo-rebrand-v1')).toBeTruthy();
    expect(within(cards[1] as HTMLElement).getByText('Worktree')).toBeTruthy();

    expect(within(cards[2] as HTMLElement).getByText('其他文件')).toBeTruthy();
  });

  it('falls back to detectProjectBadge when projectMap has no entry', () => {
    const fallbackItems: SearchResultItem[] = [
      {
        path: '/Users/jason/code/my-fallback-app/src/index.ts',
        metadata: { type: 0, size: 100, mtime: 0, ctime: 0 },
      },
      {
        path: '/tmp/loose.md',
        metadata: { type: 0, size: 100, mtime: 0, ctime: 0 },
      },
    ];

    const { container } = render(
      <ProjectGroupedView
        items={fallbackItems}
        projectMap={{}}
        selectedIndices={new Set()}
        onSelect={vi.fn()}
        onOpen={vi.fn()}
      />,
    );

    const cards = Array.from(container.querySelectorAll('.velo-project-card'));
    expect(cards).toHaveLength(2);
    expect(within(cards[0] as HTMLElement).getByText('my-fallback-app')).toBeTruthy();
    expect(within(cards[1] as HTMLElement).getByText('其他文件')).toBeTruthy();
  });

  it('folds build artifacts by default and expands/collapses them on click', () => {
    const { container } = render(
      <ProjectGroupedView
        items={sampleItems}
        projectMap={sampleProjectMap}
        selectedIndices={new Set()}
        onSelect={vi.fn()}
        onOpen={vi.fn()}
      />,
    );

    const veloCard = container.querySelector(
      '[data-repo-root="/Users/jason/code/velo"]',
    ) as HTMLElement;
    const wtCard = container.querySelector(
      '[data-repo-root="/Users/jason/code/velo-wt"]',
    ) as HTMLElement;

    // Hidden by default
    expect(veloCard.querySelector('[data-row-path*="node_modules"]')).toBeNull();
    expect(wtCard.querySelector('[data-row-path*="/target/"]')).toBeNull();

    const veloToggle = within(veloCard).getByRole('button', {
      name: /显示 1 个构建\/依赖产物/,
    });
    fireEvent.click(veloToggle);

    expect(veloCard.querySelector('[data-row-path*="node_modules"]')).toBeTruthy();
    const collapseBtn = within(veloCard).getByRole('button', {
      name: /收起 1 个构建\/依赖产物/,
    });
    fireEvent.click(collapseBtn);
    expect(veloCard.querySelector('[data-row-path*="node_modules"]')).toBeNull();
  });

  it('auto-expands artifacts when a project only contains build artifacts', () => {
    const artifactOnlyItems: SearchResultItem[] = [
      {
        path: '/Users/jason/code/web/.next/static/chunks/app.js',
        metadata: { type: 0, size: 5000, mtime: 0, ctime: 0 },
      },
      {
        path: '/Users/jason/code/web/dist/bundle.js',
        metadata: { type: 0, size: 4000, mtime: 0, ctime: 0 },
      },
    ];

    const { container } = render(
      <ProjectGroupedView
        items={artifactOnlyItems}
        projectMap={{}}
        selectedIndices={new Set()}
        onSelect={vi.fn()}
        onOpen={vi.fn()}
        onCopyPaths={vi.fn()}
      />,
    );

    expect(container.querySelector('[data-row-path*="/.next/"]')).toBeTruthy();
    expect(container.querySelector('[data-row-path*="/dist/"]')).toBeTruthy();
    expect(container.textContent).toContain('当前命中均为构建/依赖产物');

    const copyBtn = container.querySelector(
      '.velo-project-card__actions button',
    ) as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(true);
  });

  it('triggers project-level scope, terminal, and copy paths callbacks without toggling collapse', () => {
    const onScopeDirectory = vi.fn();
    const onOpenInTerminal = vi.fn();
    const onCopyPaths = vi.fn();

    const { container } = render(
      <ProjectGroupedView
        items={sampleItems}
        projectMap={sampleProjectMap}
        selectedIndices={new Set()}
        onSelect={vi.fn()}
        onOpen={vi.fn()}
        onScopeDirectory={onScopeDirectory}
        onOpenInTerminal={onOpenInTerminal}
        onCopyPaths={onCopyPaths}
      />,
    );

    const veloCard = container.querySelector(
      '[data-repo-root="/Users/jason/code/velo"]',
    ) as HTMLElement;

    fireEvent.click(within(veloCard).getByRole('button', { name: '限定此项目' }));
    expect(onScopeDirectory).toHaveBeenCalledWith('/Users/jason/code/velo');

    fireEvent.click(within(veloCard).getByRole('button', { name: '终端' }));
    expect(onOpenInTerminal).toHaveBeenCalledWith('/Users/jason/code/velo');

    fireEvent.click(within(veloCard).getByRole('button', { name: '复制路径' }));
    // Only non-build-artifact paths are passed
    expect(onCopyPaths).toHaveBeenCalledWith([
      '/Users/jason/code/velo/src/App.tsx',
      '/Users/jason/code/velo/src/utils/path.ts',
    ]);

    // Card should remain expanded after clicking action buttons
    expect(veloCard.querySelector('[data-row-path="/Users/jason/code/velo/src/App.tsx"]')).toBeTruthy();

    // Clicking the card header toggle collapses it
    fireEvent.click(veloCard.querySelector('.velo-project-card__toggle') as HTMLButtonElement);
    expect(veloCard.querySelector('[data-row-path="/Users/jason/code/velo/src/App.tsx"]')).toBeNull();
  });

  it('assigns global ⌘1..⌘9 shortcuts to visible source rows, emits ordered paths, and updates on collapse', () => {
    const onVisibleQuickOpenPathsChange = vi.fn();
    const { container } = render(
      <ProjectGroupedView
        items={sampleItems}
        projectMap={sampleProjectMap}
        selectedIndices={new Set()}
        onSelect={vi.fn()}
        onOpen={vi.fn()}
        onVisibleQuickOpenPathsChange={onVisibleQuickOpenPathsChange}
      />,
    );

    const kbdsBefore = Array.from(container.querySelectorAll('.velo-row-kbd')).map(
      (el) => el.textContent,
    );
    // 2 source items in velo + 1 in velo-wt + 1 in 其他文件 = 4 source items
    expect(kbdsBefore).toEqual(['⌘1', '⌘2', '⌘3', '⌘4']);
    expect(onVisibleQuickOpenPathsChange).toHaveBeenLastCalledWith([
      '/Users/jason/code/velo/src/App.tsx',
      '/Users/jason/code/velo/src/utils/path.ts',
      '/Users/jason/code/velo-wt/src/main.rs',
      '/tmp/random-note.txt',
    ]);

    // Collapse velo card; remaining 2 visible source items re-index to ⌘1, ⌘2
    const veloCard = container.querySelector(
      '[data-repo-root="/Users/jason/code/velo"]',
    ) as HTMLElement;
    fireEvent.click(veloCard.querySelector('.velo-project-card__toggle') as HTMLButtonElement);

    const kbdsAfter = Array.from(container.querySelectorAll('.velo-row-kbd')).map(
      (el) => el.textContent,
    );
    expect(kbdsAfter).toEqual(['⌘1', '⌘2']);
    expect(onVisibleQuickOpenPathsChange).toHaveBeenLastCalledWith([
      '/Users/jason/code/velo-wt/src/main.rs',
      '/tmp/random-note.txt',
    ]);
  });

  it('maps Shift+Click to safe additive selection without raw-index range bleed', () => {
    const onSelect = vi.fn();
    const { container } = render(
      <ProjectGroupedView
        items={sampleItems}
        projectMap={sampleProjectMap}
        selectedIndices={new Set([0])}
        onSelect={onSelect}
        onOpen={vi.fn()}
      />,
    );

    const row = container.querySelector(
      '[data-row-path="/Users/jason/code/velo-wt/src/main.rs"]',
    ) as HTMLDivElement;
    fireEvent.mouseDown(row, { button: 0, shiftKey: true });
    expect(onSelect).toHaveBeenCalledWith(2, {
      isShift: false,
      isMeta: true,
      isCtrl: false,
    });
  });

  it('handles single-click select with original rowIndex, double-click open, and context menu', () => {
    const onSelect = vi.fn();
    const onOpen = vi.fn();
    const onContextMenu = vi.fn();

    const { container } = render(
      <ProjectGroupedView
        items={sampleItems}
        projectMap={sampleProjectMap}
        selectedIndices={new Set([5])}
        onSelect={onSelect}
        onOpen={onOpen}
        onContextMenu={onContextMenu}
      />,
    );

    // path.ts is index 5 in sampleItems
    const row = container.querySelector(
      '[data-row-path="/Users/jason/code/velo/src/utils/path.ts"]',
    ) as HTMLDivElement;
    expect(row.getAttribute('aria-selected')).toBe('true');

    // Relative directory should be stripped of repoRoot
    expect(within(row).getByText('src/utils')).toBeTruthy();

    fireEvent.mouseDown(row, { button: 0, metaKey: true });
    expect(onSelect).toHaveBeenCalledWith(5, {
      isShift: false,
      isMeta: true,
      isCtrl: false,
    });

    fireEvent.doubleClick(row);
    expect(onOpen).toHaveBeenCalledWith('/Users/jason/code/velo/src/utils/path.ts');

    fireEvent.contextMenu(row);
    expect(onContextMenu).toHaveBeenCalledWith(
      expect.any(Object),
      '/Users/jason/code/velo/src/utils/path.ts',
      5,
    );
  });

  it('renders an empty state when there are no items', () => {
    const { getByRole } = render(
      <ProjectGroupedView
        items={[]}
        projectMap={{}}
        selectedIndices={new Set()}
        onSelect={vi.fn()}
        onOpen={vi.fn()}
      />,
    );

    expect(getByRole('status').textContent).toContain('没有匹配的文件');
  });
});
