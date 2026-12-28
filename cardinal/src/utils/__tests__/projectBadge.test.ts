import { describe, expect, it } from 'vitest';
import { detectProjectBadge, isImageFilePath } from '../projectBadge';

describe('detectProjectBadge', () => {
  it('extracts project name from standard workspace paths', () => {
    expect(detectProjectBadge('/Users/jason/Desktop/Code/cardinal/src/main.rs')).toBe('cardinal');
    expect(detectProjectBadge('/Users/jason/Projects/foo/README.md')).toBe('foo');
    expect(detectProjectBadge('~/repos/my-service/cmd/app.go')).toBe('my-service');
    expect(detectProjectBadge('/Users/jason/Desktop/Code/应用开发/cardinal/src/App.tsx')).toBe(
      'cardinal',
    );
    expect(
      detectProjectBadge(
        '/Users/jason/.t3/worktrees/Code/t3-a7fc9e68-1f28db31110ff704/echo-saas/src/App.tsx',
      ),
    ).toBe('echo-saas');
    expect(
      detectProjectBadge(
        '/Users/jason/.t3/worktrees/Code/t3-a7fc9e68-1f28db31110ff704/不断优化项目/kalachakra/src/App.tsx',
      ),
    ).toBe('kalachakra');
  });

  it('keeps non-ASCII project name when nested child is src or file leaf', () => {
    expect(detectProjectBadge('/Users/jason/Desktop/Code/笔记应用/src/main.ts')).toBe('笔记应用');
    expect(detectProjectBadge('/Users/jason/Desktop/Code/笔记应用/README.md')).toBe('笔记应用');
  });

  it('handles Windows-style separators', () => {
    expect(detectProjectBadge('C:\\Users\\jason\\workspace\\demo-app\\index.ts')).toBe('demo-app');
  });

  it('returns null for system directories, dotfiles, and unrecognized paths', () => {
    expect(detectProjectBadge('/System/Library/CoreServices/Finder.app')).toBeNull();
    expect(detectProjectBadge('/usr/local/bin/node')).toBeNull();
    expect(detectProjectBadge('/private/var/log/system.log')).toBeNull();
    expect(detectProjectBadge('/Users/jason/Downloads/photo.png')).toBeNull();
    expect(detectProjectBadge('/Users/jason/Code/.hidden/file.ts')).toBeNull();
    expect(detectProjectBadge('')).toBeNull();
    expect(detectProjectBadge('   ')).toBeNull();
  });
});

describe('isImageFilePath', () => {
  it('recognizes all supported image extensions case-insensitively', () => {
    const exts = [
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
    ];
    for (const ext of exts) {
      expect(isImageFilePath(`/Users/jason/Pictures/shot.${ext}`), ext).toBe(true);
      expect(isImageFilePath(`/Users/jason/Pictures/SHOT.${ext.toUpperCase()}`), ext).toBe(true);
    }
    expect(isImageFilePath('C:\\images\\cover.webp')).toBe(true);
  });

  it('rejects non-image files, dotfiles, directories, and empty strings', () => {
    expect(isImageFilePath('/Users/jason/code/app.tsx')).toBe(false);
    expect(isImageFilePath('/Users/jason/docs/vector.svg')).toBe(false);
    expect(isImageFilePath('/Users/jason/docs/photo.pdf')).toBe(false);
    expect(isImageFilePath('/Users/jason/.png')).toBe(false);
    expect(isImageFilePath('/Users/jason/noext')).toBe(false);
    expect(isImageFilePath('/Users/jason/trailing.')).toBe(false);
    expect(isImageFilePath('/Users/jason/folder/')).toBe(false);
    expect(isImageFilePath('')).toBe(false);
  });
});
