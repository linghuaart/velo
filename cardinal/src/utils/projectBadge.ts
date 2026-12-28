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

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'tiff',
  'tif',
  'heic',
  'heif',
  'ico',
  'icns',
  'avif',
]);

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

    // Advance past nested container segments (e.g. `.t3/worktrees/Code/t3-<hash>/echo-saas/...`).
    let idx = i + 1;
    while (idx < segments.length - 1 && PROJECT_CONTAINER_NAMES.has(segments[idx].toLowerCase())) {
      idx += 1;
    }
    if (idx < segments.length - 2 && /^t3-[0-9a-f-]{8,}$/i.test(segments[idx])) {
      idx += 1;
    }

    const candidate = segments[idx];
    if (!candidate || candidate.startsWith('.')) return null;

    // Handle nested grouping folder immediately under Desktop/Code (e.g. ~/Desktop/Code/应用开发/cardinal/...)
    if (
      idx + 1 < segments.length - 1 &&
      segments[idx + 1].toLowerCase() !== 'src' &&
      /[^\x00-\x7f]/.test(candidate)
    ) {
      const nested = segments[idx + 1];
      return nested && !nested.startsWith('.') ? nested : candidate;
    }

    return candidate;
  }

  return null;
}

/**
 * Returns true if the given file path ends with a supported raster/icon image extension.
 */
export function isImageFilePath(filePath: string): boolean {
  if (!filePath) return false;
  const lastSlash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const baseName = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
  if (!baseName) return false;

  const dotIndex = baseName.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) {
    return false;
  }

  const ext = baseName.slice(dotIndex + 1).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}
