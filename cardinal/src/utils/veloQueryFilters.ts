import type {
  DatePreset,
  FilterCategory,
  SavedSearch,
  SizePreset,
  SyntaxSuggestion,
} from '../types/velo';

export const SAVED_SEARCHES_STORAGE_KEY = 'velo.savedSearches';

export const CATEGORY_TOKEN_MAP: Record<Exclude<FilterCategory, 'all'>, string> = {
  folder: 'folder:',
  doc: 'doc:',
  image: 'ext:png;jpg;jpeg;webp;gif;heic;svg;tiff;bmp;ico',
  video: 'video:',
  audio: 'audio:',
  code: 'ext:ts;tsx;js;jsx;rs;py;go;java;c;cpp;h;swift;css;html;json;toml;yaml;yml;md;sh;sql',
};

export const SIZE_TOKEN_MAP: Record<Exclude<SizePreset, 'any'>, string> = {
  '10mb': 'size:>10MB',
  '100mb': 'size:>100MB',
  '1gb': 'size:>1GB',
};

export const DATE_TOKEN_MAP: Record<Exclude<DatePreset, 'any'>, string> = {
  today: 'dm:today',
  week: 'dm:pastweek',
  month: 'dm:pastmonth',
};

export const BUILTIN_SMART_PRESETS: readonly SavedSearch[] = [
  {
    id: 'builtin-large-files',
    name: '大文件雷达',
    query: 'size:>100MB',
    builtin: true,
  },
  {
    id: 'builtin-modified-today',
    name: '今日修改',
    query: 'dm:today',
    builtin: true,
  },
  {
    id: 'builtin-recent-docs',
    name: '近7天文档',
    query: 'doc: dm:pastweek',
    builtin: true,
  },
  {
    id: 'builtin-image-assets',
    name: '图片素材',
    query: 'ext:png;jpg;jpeg;webp;heic',
    builtin: true,
  },
  {
    id: 'builtin-code-repos',
    name: '代码仓库',
    query: 'ext:ts;tsx;rs;py;go;md',
    builtin: true,
  },
  {
    id: 'builtin-installers-archives',
    name: '安装包/压缩包',
    query: 'ext:dmg;pkg;zip;tar;gz size:>20MB',
    builtin: true,
  },
];

export const SYNTAX_OPERATORS: readonly SyntaxSuggestion[] = [
  {
    id: 'op-ext',
    token: 'ext:',
    insertText: 'ext:',
    titleZh: '扩展名',
    titleEn: 'Extension',
    description: '按文件扩展名筛选，多个用分号分隔',
    example: 'ext:png;jpg;webp',
    category: 'type',
    appendSpace: false,
  },
  {
    id: 'op-size',
    token: 'size:',
    insertText: 'size:',
    titleZh: '文件大小',
    titleEn: 'Size',
    description: '按体积筛选，支持 > / < / 区间',
    example: 'size:>100MB',
    category: 'meta',
    appendSpace: false,
  },
  {
    id: 'op-dm',
    token: 'dm:',
    insertText: 'dm:',
    titleZh: '修改时间',
    titleEn: 'Date Modified',
    description: '按最后修改时间筛选',
    example: 'dm:today / dm:pastweek',
    category: 'meta',
    appendSpace: false,
  },
  {
    id: 'op-dc',
    token: 'dc:',
    insertText: 'dc:',
    titleZh: '创建时间',
    titleEn: 'Date Created',
    description: '按创建时间筛选',
    example: 'dc:pastmonth',
    category: 'meta',
    appendSpace: false,
  },
  {
    id: 'op-tag',
    token: 'tag:',
    insertText: 'tag:',
    titleZh: 'Finder 标签',
    titleEn: 'Finder Tag',
    description: '匹配 macOS Finder 颜色或自定义标签',
    example: 'tag:Red',
    category: 'meta',
    appendSpace: false,
  },
  {
    id: 'op-in',
    token: 'in:',
    insertText: 'in:',
    titleZh: '指定目录',
    titleEn: 'In Directory',
    description: '限定在指定目录内递归搜索',
    example: 'in:~/Downloads',
    category: 'path',
    appendSpace: false,
  },
  {
    id: 'op-content',
    token: 'content:',
    insertText: 'content:',
    titleZh: '文件内容',
    titleEn: 'Content',
    description: '在文本文件内容中检索关键词',
    example: 'content:TODO',
    category: 'meta',
    appendSpace: false,
  },
  {
    id: 'op-folder',
    token: 'folder:',
    insertText: 'folder:',
    titleZh: '仅文件夹',
    titleEn: 'Folders Only',
    description: '只显示目录结果',
    example: 'folder: build',
    category: 'type',
    appendSpace: true,
  },
  {
    id: 'op-file',
    token: 'file:',
    insertText: 'file:',
    titleZh: '仅文件',
    titleEn: 'Files Only',
    description: '排除文件夹，仅显示文件',
    example: 'file: report',
    category: 'type',
    appendSpace: true,
  },
  {
    id: 'op-regex',
    token: 'regex:',
    insertText: 'regex:',
    titleZh: '正则表达式',
    titleEn: 'Regex',
    description: '使用正则表达式匹配文件名',
    example: 'regex:^IMG_\\d{4}',
    category: 'logic',
    appendSpace: false,
  },
  {
    id: 'op-audio',
    token: 'audio:',
    insertText: 'audio:',
    titleZh: '音频文件',
    titleEn: 'Audio',
    description: '匹配常见音频格式',
    example: 'audio: podcast',
    category: 'type',
    appendSpace: true,
  },
  {
    id: 'op-video',
    token: 'video:',
    insertText: 'video:',
    titleZh: '视频文件',
    titleEn: 'Video',
    description: '匹配常见视频格式',
    example: 'video: 4k',
    category: 'type',
    appendSpace: true,
  },
  {
    id: 'op-doc',
    token: 'doc:',
    insertText: 'doc:',
    titleZh: '文档文件',
    titleEn: 'Documents',
    description: '匹配 PDF / Office / 文本等文档',
    example: 'doc: dm:pastweek',
    category: 'type',
    appendSpace: true,
  },
  {
    id: 'op-not',
    token: '!',
    insertText: '!',
    titleZh: '排除条件',
    titleEn: 'Exclude (NOT)',
    description: '排除匹配后续表达式的结果',
    example: '!node_modules',
    category: 'logic',
    appendSpace: false,
  },
];

const CONTEXTUAL_VALUE_SUGGESTIONS: Record<string, readonly SyntaxSuggestion[]> = {
  'dm:': [
    {
      id: 'val-dm-today',
      token: 'dm:today',
      insertText: 'dm:today',
      titleZh: '今天修改',
      titleEn: 'Modified Today',
      description: '当天内发生修改的项目',
      example: 'dm:today',
      category: 'meta',
      appendSpace: true,
    },
    {
      id: 'val-dm-yesterday',
      token: 'dm:yesterday',
      insertText: 'dm:yesterday',
      titleZh: '昨天修改',
      titleEn: 'Yesterday',
      description: '昨天发生修改的项目',
      example: 'dm:yesterday',
      category: 'meta',
      appendSpace: true,
    },
    {
      id: 'val-dm-pastweek',
      token: 'dm:pastweek',
      insertText: 'dm:pastweek',
      titleZh: '最近 7 天',
      titleEn: 'Past Week',
      description: '过去一周内修改',
      example: 'dm:pastweek',
      category: 'meta',
      appendSpace: true,
    },
    {
      id: 'val-dm-pastmonth',
      token: 'dm:pastmonth',
      insertText: 'dm:pastmonth',
      titleZh: '最近 30 天',
      titleEn: 'Past Month',
      description: '过去一个月内修改',
      example: 'dm:pastmonth',
      category: 'meta',
      appendSpace: true,
    },
    {
      id: 'val-dm-pastyear',
      token: 'dm:pastyear',
      insertText: 'dm:pastyear',
      titleZh: '最近一年',
      titleEn: 'Past Year',
      description: '过去一年内修改',
      example: 'dm:pastyear',
      category: 'meta',
      appendSpace: true,
    },
  ],
  'dc:': [
    {
      id: 'val-dc-today',
      token: 'dc:today',
      insertText: 'dc:today',
      titleZh: '今天创建',
      titleEn: 'Created Today',
      description: '当天内创建的项目',
      example: 'dc:today',
      category: 'meta',
      appendSpace: true,
    },
    {
      id: 'val-dc-pastweek',
      token: 'dc:pastweek',
      insertText: 'dc:pastweek',
      titleZh: '近 7 天创建',
      titleEn: 'Past Week',
      description: '过去一周内创建',
      example: 'dc:pastweek',
      category: 'meta',
      appendSpace: true,
    },
    {
      id: 'val-dc-pastmonth',
      token: 'dc:pastmonth',
      insertText: 'dc:pastmonth',
      titleZh: '近 30 天创建',
      titleEn: 'Past Month',
      description: '过去一个月内创建',
      example: 'dc:pastmonth',
      category: 'meta',
      appendSpace: true,
    },
  ],
  'size:': [
    {
      id: 'val-size-10mb',
      token: 'size:>10MB',
      insertText: 'size:>10MB',
      titleZh: '大于 10 MB',
      titleEn: '> 10 MB',
      description: '筛选中等及以上文件',
      example: 'size:>10MB',
      category: 'meta',
      appendSpace: true,
    },
    {
      id: 'val-size-100mb',
      token: 'size:>100MB',
      insertText: 'size:>100MB',
      titleZh: '大于 100 MB',
      titleEn: '> 100 MB',
      description: '快速定位大文件',
      example: 'size:>100MB',
      category: 'meta',
      appendSpace: true,
    },
    {
      id: 'val-size-1gb',
      token: 'size:>1GB',
      insertText: 'size:>1GB',
      titleZh: '大于 1 GB',
      titleEn: '> 1 GB',
      description: '排查超大视频、镜像与压缩包',
      example: 'size:>1GB',
      category: 'meta',
      appendSpace: true,
    },
    {
      id: 'val-size-empty',
      token: 'size:0',
      insertText: 'size:0',
      titleZh: '空文件',
      titleEn: 'Empty (0 B)',
      description: '查找 0 字节文件',
      example: 'size:0',
      category: 'meta',
      appendSpace: true,
    },
  ],
  'ext:': [
    {
      id: 'val-ext-image',
      token: 'ext:png;jpg;webp;heic',
      insertText: 'ext:png;jpg;webp;heic',
      titleZh: '常见图片',
      titleEn: 'Images',
      description: 'PNG / JPG / WebP / HEIC',
      example: 'ext:png;jpg;webp;heic',
      category: 'type',
      appendSpace: true,
    },
    {
      id: 'val-ext-doc',
      token: 'ext:pdf;docx;xlsx;pptx;md',
      insertText: 'ext:pdf;docx;xlsx;pptx;md',
      titleZh: '办公文档',
      titleEn: 'Office & PDF',
      description: 'PDF / Word / Excel / PPT / Markdown',
      example: 'ext:pdf;docx;xlsx;pptx;md',
      category: 'type',
      appendSpace: true,
    },
    {
      id: 'val-ext-archive',
      token: 'ext:dmg;pkg;zip;tar;gz',
      insertText: 'ext:dmg;pkg;zip;tar;gz',
      titleZh: '安装包与压缩包',
      titleEn: 'Installers & Archives',
      description: 'DMG / PKG / ZIP / TAR / GZ',
      example: 'ext:dmg;pkg;zip;tar;gz',
      category: 'type',
      appendSpace: true,
    },
  ],
};

type TokenSpan = {
  value: string;
  start: number;
  end: number;
  quoted: boolean;
};

function tokenizeQuery(query: string): TokenSpan[] {
  const tokens: TokenSpan[] = [];
  let i = 0;
  const len = query.length;

  while (i < len) {
    while (i < len && /\s/.test(query[i])) {
      i += 1;
    }
    if (i >= len) break;

    const start = i;
    let inQuotes = false;
    let hasQuotes = false;

    while (i < len) {
      const ch = query[i];
      if (ch === '"' && query[i - 1] !== '\\') {
        inQuotes = !inQuotes;
        hasQuotes = true;
        i += 1;
        continue;
      }
      if (!inQuotes && /\s/.test(ch)) {
        break;
      }
      i += 1;
    }

    tokens.push({
      value: query.slice(start, i),
      start,
      end: i,
      quoted: hasQuotes,
    });
  }

  return tokens;
}

function normalizeExtList(raw: string): string {
  return raw
    .toLowerCase()
    .split(/[;,]/)
    .map((ext) => ext.trim())
    .filter(Boolean)
    .sort()
    .join(';');
}

const IMAGE_EXT_SIGNATURE = normalizeExtList(CATEGORY_TOKEN_MAP.image.slice('ext:'.length));
const CODE_EXT_SIGNATURE = normalizeExtList(CATEGORY_TOKEN_MAP.code.slice('ext:'.length));

function matchCategoryToken(token: string): Exclude<FilterCategory, 'all'> | null {
  const lower = token.toLowerCase();
  if (lower === 'folder:') return 'folder';
  if (lower === 'doc:') return 'doc';
  if (lower === 'video:') return 'video';
  if (lower === 'audio:') return 'audio';
  if (lower.startsWith('ext:')) {
    const signature = normalizeExtList(lower.slice(4));
    if (signature === IMAGE_EXT_SIGNATURE) return 'image';
    if (signature === CODE_EXT_SIGNATURE) return 'code';
  }
  return null;
}

function matchSizeToken(token: string): Exclude<SizePreset, 'any'> | null {
  const lower = token.toLowerCase();
  if (lower === 'size:>10mb') return '10mb';
  if (lower === 'size:>100mb') return '100mb';
  if (lower === 'size:>1gb') return '1gb';
  return null;
}

function matchDateToken(token: string): Exclude<DatePreset, 'any'> | null {
  const lower = token.toLowerCase();
  if (lower === 'dm:today') return 'today';
  if (lower === 'dm:pastweek') return 'week';
  if (lower === 'dm:pastmonth') return 'month';
  return null;
}

function rebuildQuery(tokens: readonly string[]): string {
  return tokens
    .map((token) => token.trim())
    .filter(Boolean)
    .join(' ');
}

export function detectActiveFilters(query: string): {
  category: FilterCategory;
  size: SizePreset;
  date: DatePreset;
} {
  let category: FilterCategory = 'all';
  let size: SizePreset = 'any';
  let date: DatePreset = 'any';

  for (const span of tokenizeQuery(query)) {
    if (span.quoted) continue;

    const matchedCategory = matchCategoryToken(span.value);
    if (matchedCategory) {
      category = matchedCategory;
      continue;
    }

    const matchedSize = matchSizeToken(span.value);
    if (matchedSize) {
      size = matchedSize;
      continue;
    }

    const matchedDate = matchDateToken(span.value);
    if (matchedDate) {
      date = matchedDate;
    }
  }

  return { category, size, date };
}

export function applyCategoryFilter(query: string, category: FilterCategory): string {
  const kept = tokenizeQuery(query)
    .filter((span) => span.quoted || matchCategoryToken(span.value) === null)
    .map((span) => span.value);

  if (category === 'all') {
    return rebuildQuery(kept);
  }

  return rebuildQuery([CATEGORY_TOKEN_MAP[category], ...kept]);
}

export function applySizeFilter(query: string, size: SizePreset): string {
  const kept = tokenizeQuery(query)
    .filter((span) => span.quoted || matchSizeToken(span.value) === null)
    .map((span) => span.value);

  if (size === 'any') {
    return rebuildQuery(kept);
  }

  return rebuildQuery([...kept, SIZE_TOKEN_MAP[size]]);
}

export function applyDateFilter(query: string, date: DatePreset): string {
  const kept = tokenizeQuery(query)
    .filter((span) => span.quoted || matchDateToken(span.value) === null)
    .map((span) => span.value);

  if (date === 'any') {
    return rebuildQuery(kept);
  }

  return rebuildQuery([...kept, DATE_TOKEN_MAP[date]]);
}

export function clearManagedFilters(query: string): string {
  const kept = tokenizeQuery(query)
    .filter(
      (span) =>
        span.quoted ||
        (matchCategoryToken(span.value) === null &&
          matchSizeToken(span.value) === null &&
          matchDateToken(span.value) === null),
    )
    .map((span) => span.value);

  return rebuildQuery(kept);
}

function getActiveTokenAtCursor(
  query: string,
  cursorPos: number,
): { token: string; start: number; end: number; insideQuotes: boolean } {
  const safeCursor = Math.max(0, Math.min(cursorPos, query.length));
  const spans = tokenizeQuery(query);

  for (const span of spans) {
    if (safeCursor >= span.start && safeCursor <= span.end) {
      return {
        token: span.value,
        start: span.start,
        end: span.end,
        insideQuotes: span.quoted,
      };
    }
  }

  return { token: '', start: safeCursor, end: safeCursor, insideQuotes: false };
}

export function getSyntaxSuggestions(query: string, cursorPos: number): SyntaxSuggestion[] {
  const active = getActiveTokenAtCursor(query, cursorPos);
  if (active.insideQuotes) {
    return [];
  }

  const raw = active.token;
  if (!raw) {
    return [...SYNTAX_OPERATORS];
  }

  const lower = raw.toLowerCase();

  for (const [prefix, values] of Object.entries(CONTEXTUAL_VALUE_SUGGESTIONS)) {
    if (lower.startsWith(prefix)) {
      const valueNeedle = lower.slice(prefix.length);
      if (!valueNeedle) {
        return [...values];
      }
      return values.filter(
        (item) =>
          item.token.toLowerCase().includes(lower) ||
          item.titleZh.toLowerCase().includes(valueNeedle) ||
          item.titleEn.toLowerCase().includes(valueNeedle),
      );
    }
  }

  const matches = SYNTAX_OPERATORS.filter((item) => {
    const tokenLower = item.token.toLowerCase();
    return (
      tokenLower.startsWith(lower) ||
      tokenLower.includes(lower) ||
      item.titleEn.toLowerCase().includes(lower) ||
      item.titleZh.toLowerCase().includes(lower)
    );
  });

  return matches.sort((a, b) => {
    const aStarts = a.token.toLowerCase().startsWith(lower) ? 0 : 1;
    const bStarts = b.token.toLowerCase().startsWith(lower) ? 0 : 1;
    return aStarts - bStarts;
  });
}

export function applySyntaxSuggestion(
  query: string,
  cursorPos: number,
  insertText: string,
): { nextQuery: string; nextCursorPos: number } {
  const safeCursor = Math.max(0, Math.min(cursorPos, query.length));
  const active = getActiveTokenAtCursor(query, safeCursor);

  const shouldAppendSpace =
    !/[:!]$/.test(insertText) ||
    insertText === 'folder:' ||
    insertText === 'file:' ||
    insertText === 'audio:' ||
    insertText === 'video:' ||
    insertText === 'doc:';

  const before = query.slice(0, active.start);
  const after = query.slice(active.end);
  const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
  const needsTrailingSpace = shouldAppendSpace && (after.length === 0 || !/^\s/.test(after));

  const prefix = needsLeadingSpace ? `${before} ` : before;
  const suffix = needsTrailingSpace ? ` ${after}` : after;
  const nextQuery = `${prefix}${insertText}${suffix}`;
  const nextCursorPos =
    prefix.length + insertText.length + (shouldAppendSpace && after.length === 0 ? 1 : 0);

  return { nextQuery, nextCursorPos };
}

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return null;
    }
    return window.localStorage;
  } catch {
    return null;
  }
}

function isValidSavedSearch(item: unknown): item is SavedSearch {
  if (!item || typeof item !== 'object') return false;
  const candidate = item as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    candidate.id.trim().length > 0 &&
    typeof candidate.name === 'string' &&
    candidate.name.trim().length > 0 &&
    typeof candidate.query === 'string'
  );
}

export function loadSavedSearches(): SavedSearch[] {
  const storage = getStorage();
  if (!storage) {
    return [];
  }

  try {
    const raw = storage.getItem(SAVED_SEARCHES_STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter(isValidSavedSearch)
      .filter((item) => !item.builtin)
      .map((item) => ({
        id: item.id,
        name: item.name.trim(),
        query: item.query,
        ...(typeof item.directoryQuery === 'string' && item.directoryQuery.trim()
          ? { directoryQuery: item.directoryQuery }
          : {}),
      }));
  } catch {
    return [];
  }
}

export function saveSavedSearches(searches: readonly SavedSearch[]): void {
  const storage = getStorage();
  if (!storage) {
    return;
  }

  try {
    const serializable = searches
      .filter((item) => !item.builtin)
      .map((item) => ({
        id: item.id,
        name: item.name.trim(),
        query: item.query,
        ...(item.directoryQuery ? { directoryQuery: item.directoryQuery } : {}),
      }));
    storage.setItem(SAVED_SEARCHES_STORAGE_KEY, JSON.stringify(serializable));
  } catch {
    // Ignore quota or restricted-storage failures gracefully.
  }
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${BYTE_UNITS[unitIndex]}`;
}

export function formatPercent(share: number): string {
  if (!Number.isFinite(share) || share <= 0) return '0%';
  const pct = share * 100;
  if (pct < 0.1) return '<0.1%';
  if (pct >= 10) return `${pct.toFixed(0)}%`;
  return `${pct.toFixed(1)}%`;
}

export function normalizeDirectoryScopeForCompare(raw: string | null | undefined): string {
  if (!raw) return '';
  let trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed.length > 1) {
    trimmed = trimmed.replace(/\/+$/, '');
  }
  return trimmed;
}

export function formatDirectoryScopeQuery(raw: string): string {
  const normalized = normalizeDirectoryScopeForCompare(raw);
  if (!normalized) return '';
  const withTrailingSlash = normalized === '/' ? '/' : `${normalized}/`;
  const escaped = withTrailingSlash.replace(/"/g, '\\"');
  return /\s/.test(withTrailingSlash) ? `"${escaped}"` : withTrailingSlash;
}
