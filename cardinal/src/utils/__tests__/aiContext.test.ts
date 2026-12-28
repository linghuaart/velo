import { describe, expect, it } from 'vitest';

import {
  buildVeloMcpConfigJson,
  detectProjectBadge,
  formatAiMarkdownContext,
  formatAiPathsReference,
  languageFromPath,
} from '../aiContext';

describe('formatAiPathsReference', () => {
  it('returns empty string for empty input', () => {
    expect(formatAiPathsReference([])).toBe('');
  });

  it('formats a single path with @ prefix', () => {
    expect(formatAiPathsReference(['/Users/jason/repo/src/main.rs'])).toBe(
      '@/Users/jason/repo/src/main.rs',
    );
  });

  it('formats multiple paths separated by newlines and quotes paths with spaces', () => {
    expect(
      formatAiPathsReference([
        '/Users/jason/repo/src/index.ts',
        '/Users/jason/My Projects/app/README.md',
        '/Users/jason/dir/file "quoted".txt',
      ]),
    ).toBe(
      [
        '@/Users/jason/repo/src/index.ts',
        '@"/Users/jason/My Projects/app/README.md"',
        '@"/Users/jason/dir/file \\"quoted\\".txt"',
      ].join('\n'),
    );
  });
});

describe('languageFromPath', () => {
  it('maps common source and config extensions to markdown fence tags', () => {
    const cases: Array<[string, string]> = [
      ['src/app.ts', 'ts'],
      ['src/App.tsx', 'tsx'],
      ['scripts/run.js', 'js'],
      ['src/Button.jsx', 'jsx'],
      ['src/main.rs', 'rs'],
      ['tools/check.py', 'py'],
      ['cmd/server/main.go', 'go'],
      ['ios/App.swift', 'swift'],
      ['package.json', 'json'],
      ['Cargo.toml', 'toml'],
      ['ci/workflow.yaml', 'yaml'],
      ['ci/workflow.yml', 'yaml'],
      ['src/styles.css', 'css'],
      ['public/index.html', 'html'],
      ['docs/README.md', 'md'],
      ['scripts/deploy.sh', 'sh'],
      ['db/schema.sql', 'sql'],
      ['Dockerfile', 'dockerfile'],
      ['Makefile', 'makefile'],
    ];

    for (const [path, expected] of cases) {
      expect(languageFromPath(path), path).toBe(expected);
    }
  });

  it('returns empty string for unknown extensions, dotfiles, and empty paths', () => {
    expect(languageFromPath('')).toBe('');
    expect(languageFromPath('/tmp/binary.unknownext')).toBe('');
    expect(languageFromPath('/tmp/.gitignore')).toBe('');
    expect(languageFromPath('/tmp/noextension')).toBe('');
  });
});

describe('formatAiMarkdownContext', () => {
  it('returns empty string when given no snippets', () => {
    expect(formatAiMarkdownContext([])).toBe('');
  });

  it('formats snippets with headings, language fences, and truncation notice', () => {
    const output = formatAiMarkdownContext([
      {
        path: '/repo/src/main.rs',
        content: 'fn main() {\n    println!("hi");\n}\n',
      },
      {
        path: '/repo/README.md',
        content: '# Title\n```ts\nconst x = 1;\n```\n',
        truncated: true,
      },
    ]);

    expect(output).toContain('### `/repo/src/main.rs`\n```rs\nfn main() {\n    println!("hi");\n}\n```');
    expect(output).toContain(
      '### `/repo/README.md`\n> Note: content truncated to fit context limit.\n````md\n# Title\n```ts\nconst x = 1;\n```\n````',
    );
  });
});

describe('detectProjectBadge', () => {
  it('extracts project name from standard workspace paths', () => {
    expect(detectProjectBadge('/Users/jason/Desktop/Code/cardinal/src/main.rs')).toBe('cardinal');
    expect(detectProjectBadge('/Users/jason/Projects/foo/README.md')).toBe('foo');
    expect(detectProjectBadge('~/repos/my-service/cmd/app.go')).toBe('my-service');
    expect(detectProjectBadge('/Users/jason/Desktop/Code/应用开发/cardinal/src/App.tsx')).toBe(
      'cardinal',
    );
  });

  it('returns null for system directories and unrecognized paths', () => {
    expect(detectProjectBadge('/System/Library/CoreServices/Finder.app')).toBeNull();
    expect(detectProjectBadge('/usr/local/bin/node')).toBeNull();
    expect(detectProjectBadge('/private/var/log/system.log')).toBeNull();
    expect(detectProjectBadge('/Users/jason/Downloads/photo.png')).toBeNull();
    expect(detectProjectBadge('')).toBeNull();
  });
});

describe('buildVeloMcpConfigJson', () => {
  it('uses default command when binaryPath is omitted', () => {
    const parsed = JSON.parse(buildVeloMcpConfigJson());
    expect(parsed).toEqual({
      mcpServers: {
        velo: {
          command: 'velo-mcp',
          args: ['serve'],
        },
      },
    });
  });

  it('uses explicit binaryPath when provided and ignores blank override', () => {
    const custom = JSON.parse(buildVeloMcpConfigJson('/usr/local/bin/velo-mcp'));
    expect(custom.mcpServers.velo.command).toBe('/usr/local/bin/velo-mcp');

    const blank = JSON.parse(buildVeloMcpConfigJson('   '));
    expect(blank.mcpServers.velo.command).toBe('velo-mcp');
  });
});
