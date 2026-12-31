import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QuickHomePanel } from '../QuickHomePanel';
import { useFullDiskAccessPermission } from '../../hooks/useFullDiskAccessPermission';

const invokeMock = vi.fn();
const listenMock = vi.fn();
const checkFdaMock = vi.fn();
const requestFdaMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));

vi.mock('tauri-plugin-macos-permissions-api', () => ({
  checkFullDiskAccessPermission: (...args: unknown[]) => checkFdaMock(...args),
  requestFullDiskAccessPermission: (...args: unknown[]) => requestFdaMock(...args),
}));

const sampleScopes = [
  { id: 'desktop', label: '桌面', path: '/Users/jason/Desktop', kind: 'desktop' },
  {
    id: 'wechat',
    label: '微信文件',
    path: '/Users/jason/Library/Containers/com.tencent.xinWeChat/Data',
    kind: 'wechat',
  },
  {
    id: 'feishu',
    label: '飞书文件',
    path: '/Users/jason/Library/Containers/com.electron.lark/Data',
    kind: 'feishu',
  },
];

describe('FDA De-noising & Just-In-Time Triggers', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    listenMock.mockReset();
    checkFdaMock.mockReset();
    requestFdaMock.mockReset();
    window.localStorage.clear();

    invokeMock.mockResolvedValue(undefined);
    listenMock.mockResolvedValue(() => {});
    checkFdaMock.mockResolvedValue(false);
    requestFdaMock.mockResolvedValue(undefined);
  });

  it('intercepts protected chat scopes when FDA is denied while keeping normal scopes instant', () => {
    const onScopeDirectory = vi.fn();
    const onOpenFullDiskAccessGuide = vi.fn();

    render(
      <QuickHomePanel
        recentFiles={[]}
        quickScopes={sampleScopes}
        savedSearches={[]}
        scannedFiles={1200}
        onOpenFile={vi.fn()}
        onRevealInFinder={vi.fn()}
        onScopeDirectory={onScopeDirectory}
        onApplyPreset={vi.fn()}
        onBrowseAllFiles={vi.fn()}
        fullDiskAccessStatus="denied"
        onOpenFullDiskAccessGuide={onOpenFullDiskAccessGuide}
      />,
    );

    const wechatButton = screen.getByRole('button', { name: '微信文件' });
    const desktopButton = screen.getByRole('button', { name: '桌面' });

    expect(wechatButton).toHaveClass('velo-home-scope-pill--needs-fda');
    expect(wechatButton).toHaveAttribute(
      'title',
      '微信文件目录受 macOS 隐私保护，点击开启完全磁盘访问权限后即可极速检索',
    );
    expect(wechatButton.querySelector('.velo-home-scope-pill__lock')).not.toBeNull();
    expect(desktopButton).not.toHaveClass('velo-home-scope-pill--needs-fda');
    expect(desktopButton.querySelector('.velo-home-scope-pill__lock')).toBeNull();

    fireEvent.click(wechatButton);
    expect(onOpenFullDiskAccessGuide).toHaveBeenCalledTimes(1);
    expect(onOpenFullDiskAccessGuide).toHaveBeenCalledWith('微信文件');
    expect(onScopeDirectory).not.toHaveBeenCalled();

    fireEvent.click(desktopButton);
    expect(onScopeDirectory).toHaveBeenCalledTimes(1);
    expect(onScopeDirectory).toHaveBeenCalledWith('/Users/jason/Desktop');
  });

  it('opens protected chat scopes directly when FDA is granted', () => {
    const onScopeDirectory = vi.fn();
    const onOpenFullDiskAccessGuide = vi.fn();

    render(
      <QuickHomePanel
        recentFiles={[]}
        quickScopes={sampleScopes}
        savedSearches={[]}
        scannedFiles={1200}
        onOpenFile={vi.fn()}
        onRevealInFinder={vi.fn()}
        onScopeDirectory={onScopeDirectory}
        onApplyPreset={vi.fn()}
        onBrowseAllFiles={vi.fn()}
        fullDiskAccessStatus="granted"
        onOpenFullDiskAccessGuide={onOpenFullDiskAccessGuide}
      />,
    );

    const wechatButton = screen.getByRole('button', { name: '微信文件' });
    expect(wechatButton).not.toHaveClass('velo-home-scope-pill--needs-fda');
    expect(wechatButton.querySelector('.velo-home-scope-pill__lock')).toBeNull();

    fireEvent.click(wechatButton);
    expect(onScopeDirectory).toHaveBeenCalledTimes(1);
    expect(onScopeDirectory).toHaveBeenCalledWith(sampleScopes[1].path);
    expect(onOpenFullDiskAccessGuide).not.toHaveBeenCalled();
  });

  it('launches floating FDA guide and System Settings without blocking main window', async () => {
    const { result } = renderHook(() => useFullDiskAccessPermission());

    await waitFor(() => {
      expect(result.current.isChecking).toBe(false);
    });
    expect(result.current.status).toBe('denied');
    expect(result.current.skippedForPersonalMode).toBe(true);

    act(() => {
      result.current.reopenPermissionGuide();
    });

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('open_fda_guide_window');
      expect(invokeMock).toHaveBeenCalledWith('open_full_disk_access_settings');
    });
    expect(result.current.skippedForPersonalMode).toBe(true);
  });

  it('falls back to inline overlay only when open_fda_guide_window rejects', async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'open_fda_guide_window') {
        return Promise.reject(new Error('not in tauri'));
      }
      return Promise.resolve(undefined);
    });

    const { result } = renderHook(() => useFullDiskAccessPermission());

    await waitFor(() => {
      expect(result.current.isChecking).toBe(false);
    });
    expect(result.current.skippedForPersonalMode).toBe(true);

    act(() => {
      result.current.reopenPermissionGuide();
    });

    await waitFor(() => {
      expect(result.current.skippedForPersonalMode).toBe(false);
    });
    expect(invokeMock).toHaveBeenCalledWith('open_fda_guide_window');
    expect(invokeMock).not.toHaveBeenCalledWith('open_full_disk_access_settings');
  });

  it('flips status to granted when fda_permission_granted event fires', async () => {
    let handler: (() => void) | undefined;
    listenMock.mockImplementation((eventName: string, cb: () => void) => {
      if (eventName === 'fda_permission_granted') {
        handler = cb;
      }
      return Promise.resolve(() => {});
    });

    const { result } = renderHook(() => useFullDiskAccessPermission());

    await waitFor(() => {
      expect(result.current.isChecking).toBe(false);
      expect(handler).toBeDefined();
    });
    expect(result.current.status).toBe('denied');

    act(() => {
      handler?.();
    });

    expect(result.current.status).toBe('granted');
  });
});
