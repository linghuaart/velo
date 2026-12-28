import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n/config';
import { useContextMenu } from '../useContextMenu';

const mocks = vi.hoisted(() => ({
  popupMock: vi.fn().mockResolvedValue(undefined),
  menuNewMock: vi.fn(),
  invokeMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/api/menu', () => ({
  Menu: {
    new: mocks.menuNewMock,
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invokeMock,
}));

vi.mock('../../utils/openResultPath', () => ({
  openResultPath: vi.fn(),
}));

mocks.menuNewMock.mockResolvedValue({ popup: mocks.popupMock });

const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
);

const createEvent = () =>
  ({
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  }) as Pick<
    React.MouseEvent<HTMLElement>,
    'preventDefault' | 'stopPropagation'
  > as React.MouseEvent<HTMLElement>;

describe('useContextMenu', () => {
  beforeEach(async () => {
    mocks.menuNewMock.mockClear();
    mocks.popupMock.mockClear();
    mocks.invokeMock.mockClear();
    await i18n.changeLanguage('en-US');
  });

  it('uses plural Copy Paths label and shortcut when multiple paths are selected', async () => {
    const { result } = renderHook(() => useContextMenu(null), { wrapper });

    result.current.showContextMenu(createEvent(), ['/a', '/b']);

    await waitFor(() => {
      expect(mocks.menuNewMock).toHaveBeenCalled();
    });

    const items = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id: string;
      text?: string;
      accelerator?: string;
    }>;
    const copyPaths = items.find((item) => item.id === 'context_menu.copy_paths');
    expect(copyPaths?.text).toBe('Copy Paths');
    expect(copyPaths?.accelerator).toBe('Cmd+Shift+C');
  });

  it('uses singular Copy Path label when a single path is targeted', async () => {
    const { result } = renderHook(() => useContextMenu(null), { wrapper });

    result.current.showContextMenu(createEvent(), ['/a']);

    await waitFor(() => {
      expect(mocks.menuNewMock).toHaveBeenCalled();
    });

    const items = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id: string;
      text?: string;
      accelerator?: string;
    }>;
    const copyPaths = items.find((item) => item.id === 'context_menu.copy_paths');
    expect(copyPaths?.text).toBe('Copy Path');
  });

  it('uses provided target paths and ignores empty entries', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const { result } = renderHook(() => useContextMenu(null), { wrapper });

    result.current.showContextMenu(createEvent(), ['', '/clicked']);

    await waitFor(() => {
      expect(mocks.menuNewMock).toHaveBeenCalled();
    });

    const items = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id: string;
      text?: string;
      action?: () => void;
    }>;
    const copyPaths = items.find((item) => item.id === 'context_menu.copy_paths');
    expect(copyPaths?.text).toBe('Copy Path');
    copyPaths?.action?.();

    expect(writeText).toHaveBeenCalledWith('/clicked');
  });

  it('copies all selected paths to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const { result } = renderHook(() => useContextMenu(null), { wrapper });

    result.current.showContextMenu(createEvent(), ['/a', '/b']);

    await waitFor(() => {
      expect(mocks.menuNewMock).toHaveBeenCalled();
    });

    const items = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id: string;
      action?: () => void;
    }>;
    const copyPaths = items.find((item) => item.id === 'context_menu.copy_paths');
    copyPaths?.action?.();

    expect(writeText).toHaveBeenCalledWith('/a\n/b');
  });

  it('adds pin/unpin and copy image items for a single image and excludes AI items', async () => {
    const onTogglePin = vi.fn();
    const onCopyImage = vi.fn();
    const isPathPinned = vi.fn((path: string) => path === '/pinned.png');

    const { result } = renderHook(
      () =>
        useContextMenu(null, undefined, undefined, undefined, {
          onTogglePin,
          isPathPinned,
          onCopyImage,
        }),
      { wrapper },
    );

    result.current.showContextMenu(createEvent(), ['/shot.png']);
    await waitFor(() => expect(mocks.menuNewMock).toHaveBeenCalledTimes(1));

    const firstItems = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id: string;
      text?: string;
      action?: () => void;
    }>;
    expect(firstItems.some((item) => item.id === 'context_menu.copy_ai_reference')).toBe(false);
    expect(firstItems.some((item) => /AI/i.test(item.text ?? ''))).toBe(false);

    const pinItem = firstItems.find((item) => item.id === 'context_menu.toggle_pin');
    expect(pinItem?.text).toBe('置顶到首页');
    pinItem?.action?.();
    expect(onTogglePin).toHaveBeenCalledWith('/shot.png');

    const copyImgItem = firstItems.find((item) => item.id === 'context_menu.copy_image');
    expect(copyImgItem?.text).toBe('复制图片本体');
    copyImgItem?.action?.();
    expect(onCopyImage).toHaveBeenCalledWith('/shot.png');

    // Already pinned item shows 取消置顶
    mocks.menuNewMock.mockClear();
    result.current.showContextMenu(createEvent(), ['/pinned.png']);
    await waitFor(() => expect(mocks.menuNewMock).toHaveBeenCalledTimes(1));
    const pinnedItems = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id: string;
      text?: string;
    }>;
    expect(pinnedItems.find((item) => item.id === 'context_menu.toggle_pin')?.text).toBe('取消置顶');

    // Non-image single item hides copy image
    mocks.menuNewMock.mockClear();
    result.current.showContextMenu(createEvent(), ['/notes.md']);
    await waitFor(() => expect(mocks.menuNewMock).toHaveBeenCalledTimes(1));
    const textItems = mocks.menuNewMock.mock.calls[0][0].items as Array<{ id: string }>;
    expect(textItems.some((item) => item.id === 'context_menu.copy_image')).toBe(false);

    // Multi-selection hides both pin and copy image
    mocks.menuNewMock.mockClear();
    result.current.showContextMenu(createEvent(), ['/a.png', '/b.png']);
    await waitFor(() => expect(mocks.menuNewMock).toHaveBeenCalledTimes(1));
    const multiItems = mocks.menuNewMock.mock.calls[0][0].items as Array<{ id: string }>;
    expect(multiItems.some((item) => item.id === 'context_menu.toggle_pin')).toBe(false);
    expect(multiItems.some((item) => item.id === 'context_menu.copy_image')).toBe(false);
  });
});
