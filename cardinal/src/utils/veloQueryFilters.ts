import type {
  DatePreset,
  FilterCategory,
  SavedSearch,
  SizePreset,
  SyntaxSuggestion,
} from '../types/velo';
import { getStorage } from './shared';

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

const UNICODE_WS_RE = /\s/;
const TRAILING_WS_RE = /\s$/;
const LEADING_WS_RE = /^\s/;
const TRAILING_SLASHES_RE = /\/+$/;
const DOUBLE_QUOTE_GLOBAL_RE = /"/g;
const ENDS_WITH_COLON_OR_BANG_RE = /[:!]$/;

function isWhitespaceCharCode(code: number): boolean {
  if (code === 32) return true;
  if (code > 32 && code < 160) return false;
  if (code < 32) {
    return code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
  }
  return code === 160 || UNICODE_WS_RE.test(String.fromCharCode(code));
}

function toLowerIfNeeded(str: string): string {
  for (let i = 0, len = str.length; i < len; i += 1) {
    const c = str.charCodeAt(i);
    if ((c >= 65 && c <= 90) || c >= 128) {
      return str.toLowerCase();
    }
  }
  return str;
}

function equalsAsciiIgnoreCase(
  str: string,
  start: number,
  end: number,
  lowerTarget: string,
): boolean {
  const len = lowerTarget.length;
  if (end - start !== len) return false;
  for (let i = 0; i < len; i += 1) {
    let c = str.charCodeAt(start + i);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== lowerTarget.charCodeAt(i)) return false;
  }
  return true;
}

function startsWithAsciiIgnoreCase(
  str: string,
  start: number,
  end: number,
  lowerPrefix: string,
): boolean {
  const len = lowerPrefix.length;
  if (end - start < len) return false;
  for (let i = 0; i < len; i += 1) {
    let c = str.charCodeAt(start + i);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== lowerPrefix.charCodeAt(i)) return false;
  }
  return true;
}

type IndexedSuggestion = {
  item: SyntaxSuggestion;
  tokenLower: string;
  titleZhLower: string;
  titleEnLower: string;
  haystack: string;
};

function indexSuggestions(items: readonly SyntaxSuggestion[]): readonly IndexedSuggestion[] {
  return items.map((item) => {
    const tokenLower = item.token.toLowerCase();
    const titleZhLower = item.titleZh.toLowerCase();
    const titleEnLower = item.titleEn.toLowerCase();
    return {
      item,
      tokenLower,
      titleZhLower,
      titleEnLower,
      haystack: `${tokenLower}\0${titleEnLower}\0${titleZhLower}`,
    };
  });
}

const INDEXED_SYNTAX_OPERATORS: readonly IndexedSuggestion[] = indexSuggestions(SYNTAX_OPERATORS);
const CONTEXTUAL_VALUE_MAP = new Map<string, readonly IndexedSuggestion[]>(
  Object.entries(CONTEXTUAL_VALUE_SUGGESTIONS).map(([prefix, values]) => [
    prefix,
    indexSuggestions(values),
  ]),
);

function normalizeExtList(raw: string): string {
  return raw
    .toLowerCase()
    .split(/[;,]/)
    .map((ext) => ext.trim())
    .filter(Boolean)
    .sort()
    .join(';');
}

const IMAGE_EXT_RAW_LOWER = CATEGORY_TOKEN_MAP.image.slice(4).toLowerCase();
const CODE_EXT_RAW_LOWER = CATEGORY_TOKEN_MAP.code.slice(4).toLowerCase();
const IMAGE_EXT_SIGNATURE = normalizeExtList(IMAGE_EXT_RAW_LOWER);
const CODE_EXT_SIGNATURE = normalizeExtList(CODE_EXT_RAW_LOWER);

function matchCategoryTokenSlice(
  query: string,
  start: number,
  end: number,
): Exclude<FilterCategory, 'all'> | null {
  const len = end - start;
  if (len < 4) return null;
  let first = query.charCodeAt(start);
  if (first >= 65 && first <= 90) first += 32;
  switch (first) {
    case 102: // f
      return equalsAsciiIgnoreCase(query, start, end, 'folder:') ? 'folder' : null;
    case 100: // d
      return equalsAsciiIgnoreCase(query, start, end, 'doc:') ? 'doc' : null;
    case 118: // v
      return equalsAsciiIgnoreCase(query, start, end, 'video:') ? 'video' : null;
    case 97: // a
      return equalsAsciiIgnoreCase(query, start, end, 'audio:') ? 'audio' : null;
    case 101: {
      // e
      if (len <= 4 || !startsWithAsciiIgnoreCase(query, start, end, 'ext:')) {
        return null;
      }
      if (equalsAsciiIgnoreCase(query, start + 4, end, IMAGE_EXT_RAW_LOWER)) {
        return 'image';
      }
      if (equalsAsciiIgnoreCase(query, start + 4, end, CODE_EXT_RAW_LOWER)) {
        return 'code';
      }
      const extLen = len - 4;
      if (extLen >= IMAGE_EXT_SIGNATURE.length) {
        const signature = normalizeExtList(query.slice(start + 4, end));
        if (signature === IMAGE_EXT_SIGNATURE) return 'image';
        if (signature === CODE_EXT_SIGNATURE) return 'code';
      }
      return null;
    }
    default:
      return null;
  }
}

function matchSizeTokenSlice(
  query: string,
  start: number,
  end: number,
): Exclude<SizePreset, 'any'> | null {
  switch (end - start) {
    case 9:
      return equalsAsciiIgnoreCase(query, start, end, 'size:>1gb') ? '1gb' : null;
    case 10:
      return equalsAsciiIgnoreCase(query, start, end, 'size:>10mb') ? '10mb' : null;
    case 11:
      return equalsAsciiIgnoreCase(query, start, end, 'size:>100mb') ? '100mb' : null;
    default:
      return null;
  }
}

function matchDateTokenSlice(
  query: string,
  start: number,
  end: number,
): Exclude<DatePreset, 'any'> | null {
  switch (end - start) {
    case 8:
      return equalsAsciiIgnoreCase(query, start, end, 'dm:today') ? 'today' : null;
    case 11:
      return equalsAsciiIgnoreCase(query, start, end, 'dm:pastweek') ? 'week' : null;
    case 12:
      return equalsAsciiIgnoreCase(query, start, end, 'dm:pastmonth') ? 'month' : null;
    default:
      return null;
  }
}

export function detectActiveFilters(query: string): {
  category: FilterCategory;
  size: SizePreset;
  date: DatePreset;
} {
  let category: FilterCategory = 'all';
  let size: SizePreset = 'any';
  let date: DatePreset = 'any';

  const len = query.length;
  let i = 0;

  while (i < len) {
    while (i < len && isWhitespaceCharCode(query.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len) break;

    const start = i;
    let inQuotes = false;
    let hasQuotes = false;

    while (i < len) {
      const ch = query.charCodeAt(i);
      if (ch === 34 && query.charCodeAt(i - 1) !== 92) {
        inQuotes = !inQuotes;
        hasQuotes = true;
        i += 1;
        continue;
      }
      if (!inQuotes && isWhitespaceCharCode(ch)) {
        break;
      }
      i += 1;
    }

    if (hasQuotes) continue;

    const tokenLen = i - start;
    if (tokenLen < 4) continue;
    let first = query.charCodeAt(start);
    if (first >= 65 && first <= 90) first += 32;
    if (first === 100) {
      // 'd': doc: or dm:*
      if (tokenLen === 4) {
        if (equalsAsciiIgnoreCase(query, start, i, 'doc:')) category = 'doc';
      } else {
        const matchedDate = matchDateTokenSlice(query, start, i);
        if (matchedDate) date = matchedDate;
      }
    } else if (first === 115) {
      // 's': size:*
      const matchedSize = matchSizeTokenSlice(query, start, i);
      if (matchedSize) size = matchedSize;
    } else if (first === 102 || first === 118 || first === 97 || first === 101) {
      const matchedCategory = matchCategoryTokenSlice(query, start, i);
      if (matchedCategory) category = matchedCategory;
    }
  }

  return { category, size, date };
}

function rewriteFilteredQuery(
  query: string,
  prependToken: string,
  appendToken: string,
  mode: 0 | 1 | 2 | 3, // 0=category, 1=size, 2=date, 3=all managed
): string {
  const len = query.length;
  let i = 0;
  let result = prependToken;

  while (i < len) {
    while (i < len && isWhitespaceCharCode(query.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len) break;

    const start = i;
    let inQuotes = false;
    let hasQuotes = false;

    while (i < len) {
      const ch = query.charCodeAt(i);
      if (ch === 34 && query.charCodeAt(i - 1) !== 92) {
        inQuotes = !inQuotes;
        hasQuotes = true;
        i += 1;
        continue;
      }
      if (!inQuotes && isWhitespaceCharCode(ch)) {
        break;
      }
      i += 1;
    }

    if (!hasQuotes && i - start >= 4) {
      if (mode === 0) {
        if (matchCategoryTokenSlice(query, start, i) !== null) continue;
      } else if (mode === 1) {
        if (matchSizeTokenSlice(query, start, i) !== null) continue;
      } else if (mode === 2) {
        if (matchDateTokenSlice(query, start, i) !== null) continue;
      } else if (
        matchCategoryTokenSlice(query, start, i) !== null ||
        matchSizeTokenSlice(query, start, i) !== null ||
        matchDateTokenSlice(query, start, i) !== null
      ) {
        continue;
      }
    }

    const token = query.slice(start, i);
    result = result.length > 0 ? `${result} ${token}` : token;
  }

  if (appendToken) {
    result = result.length > 0 ? `${result} ${appendToken}` : appendToken;
  }

  return result;
}

export function applyCategoryFilter(query: string, category: FilterCategory): string {
  const prepend = category === 'all' ? '' : CATEGORY_TOKEN_MAP[category];
  return rewriteFilteredQuery(query, prepend, '', 0);
}

export function applySizeFilter(query: string, size: SizePreset): string {
  const append = size === 'any' ? '' : SIZE_TOKEN_MAP[size];
  return rewriteFilteredQuery(query, '', append, 1);
}

export function applyDateFilter(query: string, date: DatePreset): string {
  const append = date === 'any' ? '' : DATE_TOKEN_MAP[date];
  return rewriteFilteredQuery(query, '', append, 2);
}

export function clearManagedFilters(query: string): string {
  return rewriteFilteredQuery(query, '', '', 3);
}

function getActiveTokenAtCursor(
  query: string,
  cursorPos: number,
): { token: string; start: number; end: number; insideQuotes: boolean } {
  const len = query.length;
  const safeCursor = cursorPos <= 0 ? 0 : cursorPos >= len ? len : cursorPos;

  if (query.indexOf('"') === -1) {
    let start = safeCursor;
    while (start > 0 && !isWhitespaceCharCode(query.charCodeAt(start - 1))) {
      start -= 1;
    }
    let end = safeCursor;
    while (end < len && !isWhitespaceCharCode(query.charCodeAt(end))) {
      end += 1;
    }
    if (start === end) {
      return { token: '', start: safeCursor, end: safeCursor, insideQuotes: false };
    }
    return {
      token: query.slice(start, end),
      start,
      end,
      insideQuotes: false,
    };
  }

  let i = 0;
  while (i < len) {
    while (i < len && isWhitespaceCharCode(query.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len) break;

    const start = i;
    let inQuotes = false;
    let hasQuotes = false;

    while (i < len) {
      const ch = query.charCodeAt(i);
      if (ch === 34 && query.charCodeAt(i - 1) !== 92) {
        inQuotes = !inQuotes;
        hasQuotes = true;
        i += 1;
        continue;
      }
      if (!inQuotes && isWhitespaceCharCode(ch)) {
        break;
      }
      i += 1;
    }

    if (safeCursor >= start && safeCursor <= i) {
      return {
        token: query.slice(start, i),
        start,
        end: i,
        insideQuotes: hasQuotes,
      };
    }
    if (i > safeCursor) {
      break;
    }
  }

  return { token: '', start: safeCursor, end: safeCursor, insideQuotes: false };
}

export function getSyntaxSuggestions(query: string, cursorPos: number): SyntaxSuggestion[] {
  const len = query.length;
  const safeCursor = cursorPos <= 0 ? 0 : cursorPos >= len ? len : cursorPos;
  let raw = '';

  if (len === 0) {
    return SYNTAX_OPERATORS.slice();
  }

  if (query.indexOf('"') === -1) {
    let start = safeCursor;
    while (start > 0 && !isWhitespaceCharCode(query.charCodeAt(start - 1))) {
      start -= 1;
    }
    let end = safeCursor;
    while (end < len && !isWhitespaceCharCode(query.charCodeAt(end))) {
      end += 1;
    }
    if (start === end) {
      return SYNTAX_OPERATORS.slice();
    }
    raw = start === 0 && end === len ? query : query.slice(start, end);
  } else {
    const active = getActiveTokenAtCursor(query, safeCursor);
    if (active.insideQuotes) {
      return [];
    }
    raw = active.token;
    if (!raw) {
      return SYNTAX_OPERATORS.slice();
    }
  }

  const lower = toLowerIfNeeded(raw);
  const colonIdx = lower.indexOf(':');
  if (colonIdx >= 0) {
    const prefix = colonIdx === lower.length - 1 ? lower : lower.slice(0, colonIdx + 1);
    const values = CONTEXTUAL_VALUE_MAP.get(prefix);
    if (values) {
      if (colonIdx === lower.length - 1) {
        const out: SyntaxSuggestion[] = new Array(values.length);
        for (let i = 0; i < values.length; i += 1) {
          out[i] = values[i].item;
        }
        return out;
      }
      const valueNeedle = lower.slice(colonIdx + 1);
      const matched: SyntaxSuggestion[] = [];
      for (let i = 0; i < values.length; i += 1) {
        const entry = values[i];
        if (
          entry.tokenLower.includes(lower) ||
          entry.titleZhLower.includes(valueNeedle) ||
          entry.titleEnLower.includes(valueNeedle)
        ) {
          matched.push(entry.item);
        }
      }
      return matched;
    }
  }

  const prefixMatches: SyntaxSuggestion[] = [];
  let otherMatches: SyntaxSuggestion[] | null = null;
  for (let i = 0; i < INDEXED_SYNTAX_OPERATORS.length; i += 1) {
    const entry = INDEXED_SYNTAX_OPERATORS[i];
    if (entry.tokenLower.startsWith(lower)) {
      prefixMatches.push(entry.item);
    } else if (entry.haystack.includes(lower)) {
      if (otherMatches === null) {
        otherMatches = [entry.item];
      } else {
        otherMatches.push(entry.item);
      }
    }
  }

  if (otherMatches === null) {
    return prefixMatches;
  }
  if (prefixMatches.length === 0) {
    return otherMatches;
  }
  return prefixMatches.concat(otherMatches);
}

export function applySyntaxSuggestion(
  query: string,
  cursorPos: number,
  insertText: string,
): { nextQuery: string; nextCursorPos: number } {
  const safeCursor = Math.max(0, Math.min(cursorPos, query.length));
  const active = getActiveTokenAtCursor(query, safeCursor);

  const shouldAppendSpace =
    !ENDS_WITH_COLON_OR_BANG_RE.test(insertText) ||
    insertText === 'folder:' ||
    insertText === 'file:' ||
    insertText === 'audio:' ||
    insertText === 'video:' ||
    insertText === 'doc:';

  const before = query.slice(0, active.start);
  const after = query.slice(active.end);
  const needsLeadingSpace = before.length > 0 && !TRAILING_WS_RE.test(before);
  const needsTrailingSpace =
    shouldAppendSpace && (after.length === 0 || !LEADING_WS_RE.test(after));

  const prefix = needsLeadingSpace ? `${before} ` : before;
  const suffix = needsTrailingSpace ? ` ${after}` : after;
  const nextQuery = `${prefix}${insertText}${suffix}`;
  const nextCursorPos =
    prefix.length + insertText.length + (shouldAppendSpace && after.length === 0 ? 1 : 0);

  return { nextQuery, nextCursorPos };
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
    trimmed = trimmed.replace(TRAILING_SLASHES_RE, '');
  }
  return trimmed;
}

export function formatDirectoryScopeQuery(raw: string): string {
  const normalized = normalizeDirectoryScopeForCompare(raw);
  if (!normalized) return '';
  const withTrailingSlash = normalized === '/' ? '/' : `${normalized}/`;
  const escaped = withTrailingSlash.replace(DOUBLE_QUOTE_GLOBAL_RE, '\\"');
  return UNICODE_WS_RE.test(withTrailingSlash) ? `"${escaped}"` : withTrailingSlash;
}
