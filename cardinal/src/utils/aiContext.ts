export type AiContextSnippet = {
  path: string;
  content: string;
  truncated?: boolean;
};

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'tsx',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'jsx',
  rs: 'rs',
  py: 'py',
  pyi: 'py',
  go: 'go',
  swift: 'swift',
  json: 'json',
  jsonc: 'jsonc',
  toml: 'toml',
  yaml: 'yaml',
  yml: 'yaml',
  css: 'css',
  scss: 'scss',
  sass: 'sass',
  less: 'less',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  svg: 'xml',
  md: 'md',
  mdx: 'mdx',
  sh: 'sh',
  bash: 'sh',
  zsh: 'sh',
  fish: 'sh',
  sql: 'sql',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  rb: 'ruby',
  php: 'php',
  lua: 'lua',
  zig: 'zig',
  graphql: 'graphql',
  gql: 'graphql',
  proto: 'protobuf',
  ini: 'ini',
};

const SPECIAL_FILENAME_LANGUAGE_MAP: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  justfile: 'just',
};

const SYSTEM_ROOT_PREFIXES = [
  '/system/',
  '/library/',
  '/applications/',
  '/bin/',
  '/sbin/',
  '/usr/',
  '/var/',
  '/etc/',
  '/dev/',
  '/opt/',
  '/proc/',
  '/sys/',
  '/private/var/',
  '/private/etc/',
  '/volumes/',
];

const PROJECT_CONTAINER_NAMES = new Set([
  'code',
  'projects',
  'project',
  'repos',
  'repositories',
  'workspace',
  'workspaces',
  'developer',
  'dev',
  'github',
  'gitlab',
  'worktrees',
]);

/**
 * Format file paths as `@path` references suitable for Claude Code / Cursor / Codex / T3 Code.
 * Paths containing whitespace are wrapped in double quotes.
 */
export function formatAiPathsReference(paths: readonly string[]): string {
  const formatted: string[] = [];
  for (const rawPath of paths) {
    if (!rawPath) continue;
    if (/\s/.test(rawPath)) {
      const escaped = rawPath.replace(/"/g, '\\"');
      formatted.push(`@"${escaped}"`);
    } else {
      formatted.push(`@${rawPath}`);
    }
  }
  return formatted.join('\n');
}

/**
 * Map a file path's extension (or well-known filename) to a Markdown code fence language tag.
 * Returns an empty string for unknown extensions.
 */
export function languageFromPath(filePath: string): string {
  if (!filePath) return '';
  const lastSlash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const baseName = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
  if (!baseName) return '';

  const special = SPECIAL_FILENAME_LANGUAGE_MAP[baseName.toLowerCase()];
  if (special) return special;

  const dotIndex = baseName.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) {
    return '';
  }

  const ext = baseName.slice(dotIndex + 1).toLowerCase();
  return EXTENSION_LANGUAGE_MAP[ext] ?? '';
}

function chooseFence(content: string): string {
  let maxRun = 2;
  const matches = content.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) {
        maxRun = run.length;
      }
    }
  }
  return '`'.repeat(maxRun + 1);
}

/**
 * Build structured Markdown context blocks ready to paste into AI coding tools.
 */
export function formatAiMarkdownContext(snippets: readonly AiContextSnippet[]): string {
  if (snippets.length === 0) return '';

  return snippets
    .map(({ path, content, truncated }) => {
      const lang = languageFromPath(path);
      const fence = chooseFence(content);
      const normalized = content.endsWith('\n') ? content.slice(0, -1) : content;
      const header = `### \`${path}\``;
      const notice = truncated ? '\n> Note: content truncated to fit context limit.\n' : '\n';
      return `${header}${notice}${fence}${lang}\n${normalized}\n${fence}`;
    })
    .join('\n\n');
}

/**
 * Infer a concise project badge label from an absolute or `~/` file path.
 * Returns `null` for system directories or paths outside recognizable workspace containers.
 */
export function detectProjectBadge(filePath: string): string | null {
  if (!filePath) return null;
  const trimmed = filePath.trim();
  if (!trimmed) return null;

  const normalized = trimmed.replace(/\\/g, '/');
  const lower = normalized.toLowerCase();

  for (const prefix of SYSTEM_ROOT_PREFIXES) {
    if (lower.startsWith(prefix) || lower === prefix.slice(0, -1)) {
      return null;
    }
  }

  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;

  for (let i = 0; i < segments.length - 1; i += 1) {
    const segLower = segments[i].toLowerCase();
    if (!PROJECT_CONTAINER_NAMES.has(segLower)) continue;

    // Handle nested grouping folder immediately under Desktop/Code (e.g. ~/Desktop/Code/group/repo/...)
    const candidate = segments[i + 1];
    if (!candidate || candidate.startsWith('.')) return null;

    if (
      segLower === 'code' &&
      i > 0 &&
      segments[i - 1].toLowerCase() === 'desktop' &&
      i + 2 < segments.length &&
      segments[i + 2].toLowerCase() !== 'src' &&
      /[^\x00-\x7f]/.test(candidate)
    ) {
      const nested = segments[i + 2];
      return nested && !nested.startsWith('.') ? nested : candidate;
    }

    return candidate;
  }

  return null;
}

/**
 * Generate a standard MCP client configuration JSON snippet for Velo's local MCP server.
 */
export function buildVeloMcpConfigJson(binaryPath?: string): string {
  const command = binaryPath?.trim() || 'velo-mcp';
  return JSON.stringify(
    {
      mcpServers: {
        velo: {
          command,
          args: ['serve'],
        },
      },
    },
    null,
    2,
  );
}
