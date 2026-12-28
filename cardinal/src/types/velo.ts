export type FilePreviewKind =
  | 'image'
  | 'text'
  | 'pdf'
  | 'video'
  | 'audio'
  | 'directory'
  | 'archive'
  | 'binary';

export type FilePreviewPayload = {
  path: string;
  name: string;
  parent: string;
  extension: string | null;
  kind: FilePreviewKind;
  size: number;
  mtime: number | null;
  ctime: number | null;
  isDir: boolean;
  isSymlink: boolean;
  readonly: boolean;
  tags: string[];
  imageDimensions: [number, number] | null;
  textPreview: string | null;
  textTruncated: boolean;
  thumbnailDataUrl: string | null;
  childCount: number | null;
};

export type ThumbnailResult = {
  path: string;
  dataUrl: string | null;
};

export type TrashResult = {
  trashed: string[];
  failed: { path: string; error: string }[];
};

export type EditorInfo = {
  id: string;
  name: string;
  kind: 'editor' | 'terminal';
};

export type CacheInfoPayload = {
  dbPath: string;
  dbExists: boolean;
  dbSizeBytes: number;
  lastModified: number | null;
};

export type QuickScopeInfo = {
  id: string;
  label: string;
  path: string;
  kind: string;
};

export type VeloSearchPreferences = {
  pinyinEnabled: boolean;
  hideOnOpen: boolean;
  clearOnQuickLaunch: boolean;
  preferredEditor: string; // '' (system default) | 'cursor' | 'vscode' | 'zed' | 'xcode' | 'sublime'
  quickLaunchShortcut: string; // e.g. 'Command+Shift+Space'
  smartRankingEnabled: boolean;
  quickHomeEnabled: boolean;
  cleanModeEnabled: boolean;
  launchInLauncherMode: boolean;
};

export type ViewMode = 'list' | 'grid' | 'projects';

export type ResolvedProjectInfo = {
  path: string;
  projectName: string | null;
  repoRoot: string | null;
  gitBranch: string | null;
  isGitRepo: boolean;
  isWorktree: boolean;
  isBuildArtifact: boolean;
};

export type LayoutMode = 'workbench' | 'launcher';

export type SavedSearch = {
  id: string;
  name: string;
  query: string;
  directoryQuery?: string;
  builtin?: boolean;
};

export type FilterCategory = 'all' | 'folder' | 'doc' | 'image' | 'video' | 'audio' | 'code';

export type SizePreset = 'any' | '10mb' | '100mb' | '1gb';

export type DatePreset = 'any' | 'today' | 'week' | 'month';

export type SyntaxSuggestion = {
  id: string;
  token: string;
  insertText: string;
  titleZh: string;
  titleEn: string;
  description: string;
  example: string;
  category: 'type' | 'meta' | 'path' | 'logic';
  appendSpace?: boolean;
};
