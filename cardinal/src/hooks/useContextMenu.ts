import { useCallback } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Menu } from '@tauri-apps/api/menu';
import type { MenuItemOptions } from '@tauri-apps/api/menu';
import { useTranslation } from 'react-i18next';
import type { TrashResult } from '../types/velo';
import { openResultPath } from '../utils/openResultPath';
import { splitPath } from '../utils/path';
import { isImageFilePath } from '../utils/projectBadge';

export type UseContextMenuOptions = {
  onTogglePin?: (path: string) => void;
  isPathPinned?: (path: string) => boolean;
  onCopyImage?: (path: string) => void;
};

type UseContextMenuResult = {
  showContextMenu: (event: ReactMouseEvent<HTMLElement>, targetPaths: string[]) => void;
  showHeaderContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
};

export function useContextMenu(
  autoFitColumns: (() => void) | null = null,
  onQuickLookRequest?: () => void | Promise<void>,
  onTrashRequest?: (paths: string[]) => void,
  onOpenPath?: (path: string) => void,
  options?: UseContextMenuOptions,
): UseContextMenuResult {
  const onTogglePin = options?.onTogglePin;
  const isPathPinned = options?.isPathPinned;
  const onCopyImage = options?.onCopyImage;
  const { t } = useTranslation();
  const writeClipboard = useCallback((text: string) => {
    if (!navigator?.clipboard?.writeText) {
      return;
    }
    void navigator.clipboard.writeText(text);
  }, []);

  const buildFileMenuItems = useCallback(
    (targetPathsInput: string[]): MenuItemOptions[] => {
      const targetPaths = targetPathsInput.filter(Boolean);
      if (targetPaths.length === 0) {
        return [];
      }
      const copyLabel =
        targetPaths.length > 1 ? t('contextMenu.copyFiles') : t('contextMenu.copyFile');
      const copyFilenameLabel =
        targetPaths.length > 1 ? t('contextMenu.copyFilenames') : t('contextMenu.copyFilename');
      const copyPathLabel =
        targetPaths.length > 1 ? t('contextMenu.copyPaths') : t('contextMenu.copyPath');
      const singlePath = targetPaths.length === 1 ? targetPaths[0] : null;
      const items: MenuItemOptions[] = [
        {
          id: 'context_menu.open_item',
          text: t('contextMenu.openItem'),
          accelerator: 'Cmd+O',
          action: () => {
            const openFn = onOpenPath ?? openResultPath;
            targetPaths.forEach((itemPath) => openFn(itemPath));
          },
        },
        {
          id: 'context_menu.open_in_finder',
          text: t('contextMenu.revealInFinder'),
          accelerator: 'Cmd+R',
          action: () => {
            targetPaths.forEach((itemPath) => {
              void invoke('open_in_finder', { path: itemPath });
            });
          },
        },
        {
          id: 'context_menu.open_in_terminal',
          text: t('contextMenu.openInTerminal'),
          action: () => {
            const firstPath = targetPaths[0];
            if (firstPath) {
              void invoke('open_in_terminal', { path: firstPath }).catch((error) => {
                console.error('Failed to open folder in terminal', error);
              });
            }
          },
        },
        ...(singlePath && onTogglePin
          ? [
              {
                id: 'context_menu.toggle_pin',
                text: isPathPinned?.(singlePath) ? '取消置顶' : '置顶到首页',
                action: () => {
                  onTogglePin(singlePath);
                },
              },
            ]
          : []),
        {
          id: 'context_menu.copy_filename',
          text: copyFilenameLabel,
          action: () => {
            const filenames = targetPaths
              .map((itemPath) => splitPath(itemPath).name || itemPath)
              .join(' ');
            writeClipboard(filenames);
          },
        },
        {
          id: 'context_menu.copy_paths',
          text: copyPathLabel,
          accelerator: 'Cmd+Shift+C',
          action: () => {
            writeClipboard(targetPaths.join('\n'));
          },
        },
        ...(singlePath && isImageFilePath(singlePath) && onCopyImage
          ? [
              {
                id: 'context_menu.copy_image',
                text: '复制图片本体',
                action: () => {
                  onCopyImage(singlePath);
                },
              },
            ]
          : []),
        {
          id: 'context_menu.copy_files',
          text: copyLabel,
          accelerator: 'Cmd+C',
          action: () => {
            void invoke('copy_files_to_clipboard', { paths: targetPaths }).catch((error) => {
              console.error('Failed to copy files to clipboard', error);
            });
          },
        },
        {
          id: 'context_menu.move_to_trash',
          text: t('contextMenu.moveToTrash'),
          action: () => {
            if (onTrashRequest) {
              onTrashRequest(targetPaths);
              return;
            }
            void invoke<TrashResult>('move_to_trash', { paths: targetPaths })
              .then((result) => {
                if (result?.failed?.length) {
                  console.error('Failed to move some files to trash', result.failed);
                }
              })
              .catch((error) => {
                console.error('Failed to move files to trash', error);
              });
          },
        },
      ];

      if (onQuickLookRequest) {
        items.push({
          id: 'context_menu.quicklook',
          text: t('contextMenu.quickLook'),
          accelerator: 'Space',
          action: () => {
            void onQuickLookRequest();
          },
        });
      }

      return items;
    },
    [
      isPathPinned,
      onCopyImage,
      onOpenPath,
      onQuickLookRequest,
      onTogglePin,
      onTrashRequest,
      t,
      writeClipboard,
    ],
  );

  const buildHeaderMenuItems = useCallback((): MenuItemOptions[] => {
    if (!autoFitColumns) {
      return [];
    }

    return [
      {
        id: 'context_menu.reset_column_widths',
        text: t('contextMenu.resetColumnWidths'),
        action: () => {
          autoFitColumns();
        },
      },
    ];
  }, [autoFitColumns, t]);

  const showMenu = useCallback(async (items: MenuItemOptions[]) => {
    if (!items.length) {
      return;
    }

    try {
      const menu = await Menu.new({ items });
      await menu.popup();
    } catch (error) {
      console.error('Failed to show context menu', error);
    }
  }, []);

  const showContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>, targetPaths: string[]) => {
      event.preventDefault();
      event.stopPropagation();
      void showMenu(buildFileMenuItems(targetPaths));
    },
    [buildFileMenuItems, showMenu],
  );

  const showHeaderContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      void showMenu(buildHeaderMenuItems());
    },
    [buildHeaderMenuItems, showMenu],
  );

  return {
    showContextMenu,
    showHeaderContextMenu,
  };
}
