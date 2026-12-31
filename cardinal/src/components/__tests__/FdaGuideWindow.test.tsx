import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  invokeMock,
  emitMock,
  windowCloseMock,
  relaunchMock,
  checkFullDiskAccessPermissionMock,
  startNativeFileDragMock,
} = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  emitMock: vi.fn(),
  windowCloseMock: vi.fn(),
  relaunchMock: vi.fn(),
  checkFullDiskAccessPermissionMock: vi.fn(),
  startNativeFileDragMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@tauri-apps/api/event', () => ({
  emit: emitMock,
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    close: windowCloseMock,
  }),
}));

vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch: relaunchMock,
}));

vi.mock('tauri-plugin-macos-permissions-api', () => ({
  checkFullDiskAccessPermission: checkFullDiskAccessPermissionMock,
}));

vi.mock('../../utils/drag', () => ({
  startNativeFileDrag: startNativeFileDragMock,
}));

import { FdaGuideWindow } from '../FdaGuideWindow';

const ADHOC_TIP_TEXT =
  '若列表已有旧版 Velo（即使开关亮着），请先选中它点左下角「−」移除，再重新拖入。';

function setupDefaultInvokeMocks(
  options: {
    isAdhoc?: boolean;
    bundlePath?: string | null;
    appBundlePath?: string | null;
  } = {},
) {
  const {
    isAdhoc = false,
    bundlePath = '/Applications/Velo.app',
    appBundlePath = '/Applications/Velo.app',
  } = options;

  invokeMock.mockImplementation((cmd: string) => {
    if (cmd === 'get_code_sign_info') {
      return Promise.resolve({
        isAdhoc,
        identity: isAdhoc ? null : 'Developer ID Application: Velo',
        teamId: isAdhoc ? null : 'TEAM123456',
        bundlePath,
      });
    }
    if (cmd === 'get_app_bundle_path') {
      return Promise.resolve(appBundlePath);
    }
    if (
      cmd === 'open_in_finder' ||
      cmd === 'open_full_disk_access_settings' ||
      cmd === 'close_fda_guide_window'
    ) {
      return Promise.resolve();
    }
    return Promise.resolve(null);
  });
}

describe('FdaGuideWindow', () => {
  const originalClipboard = navigator.clipboard;
  const originalExecCommand = document.execCommand;

  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultInvokeMocks();
    emitMock.mockResolvedValue(undefined);
    windowCloseMock.mockResolvedValue(undefined);
    relaunchMock.mockResolvedValue(undefined);
    checkFullDiskAccessPermissionMock.mockResolvedValue(false);
    startNativeFileDragMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: originalExecCommand,
    });
  });

  it('shows the ad-hoc upgrade tip ONLY when get_code_sign_info returns isAdhoc: true', async () => {
    setupDefaultInvokeMocks({ isAdhoc: true });
    const { unmount } = render(<FdaGuideWindow />);

    expect(await screen.findByText(ADHOC_TIP_TEXT)).toBeInTheDocument();
    unmount();

    setupDefaultInvokeMocks({ isAdhoc: false });
    render(<FdaGuideWindow />);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('get_code_sign_info');
    });
    expect(screen.queryByText(ADHOC_TIP_TEXT)).not.toBeInTheDocument();
  });

  it('copies the resolved bundle path via clipboard API and shows 2.2s confirmation feedback', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    setupDefaultInvokeMocks({ bundlePath: '/Users/jason/Applications/Velo.app' });
    render(<FdaGuideWindow />);

    await waitFor(() => {
      expect(screen.getByText('/Users/jason/Applications/Velo.app')).toBeInTheDocument();
    });

    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /复制路径/ }));
    });

    expect(writeTextMock).toHaveBeenCalledWith('/Users/jason/Applications/Velo.app');
    expect(screen.getByText('已复制 · 点 + 后按 ⌘⇧G 粘贴')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(2200);
    });
    expect(screen.queryByText('已复制 · 点 + 后按 ⌘⇧G 粘贴')).not.toBeInTheDocument();
  });

  it('falls back to execCommand copy when clipboard.writeText fails in WKWebView', async () => {
    const writeTextMock = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    const execCommandMock = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommandMock,
    });

    setupDefaultInvokeMocks({ bundlePath: null, appBundlePath: null });
    render(<FdaGuideWindow />);

    fireEvent.click(screen.getByRole('button', { name: /复制路径/ }));

    expect(await screen.findByText('已复制 · 点 + 后按 ⌘⇧G 粘贴')).toBeInTheDocument();
    expect(writeTextMock).toHaveBeenCalledWith('/Applications/Velo.app');
    expect(execCommandMock).toHaveBeenCalledWith('copy');
  });

  it('invokes open_in_finder, open_full_disk_access_settings, and native drag cleanly', async () => {
    setupDefaultInvokeMocks({ bundlePath: '/Applications/Velo.app' });
    render(<FdaGuideWindow />);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('get_code_sign_info');
    });

    fireEvent.click(screen.getByRole('button', { name: '访达显示' }));
    expect(invokeMock).toHaveBeenCalledWith('open_in_finder', { path: '/Applications/Velo.app' });

    fireEvent.click(screen.getByRole('button', { name: '重新打开设置' }));
    expect(invokeMock).toHaveBeenCalledWith('open_full_disk_access_settings');

    const dragTile = screen.getByLabelText('按住拖入系统设置的完全磁盘访问权限列表');
    fireEvent.dragStart(dragTile);
    expect(startNativeFileDragMock).toHaveBeenCalledWith(
      expect.objectContaining({
        paths: ['/Applications/Velo.app'],
        mode: 'copy',
      }),
    );
  });

  it('calls relaunch() when clicking primary CTA and shows fallback hint on error', async () => {
    relaunchMock.mockRejectedValueOnce(new Error('relaunch unavailable'));
    render(<FdaGuideWindow />);

    const cta = screen.getByRole('button', { name: '我已开启，立即重启 Velo 生效' });
    fireEvent.click(cta);

    expect(relaunchMock).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('重启未触发，请按 ⌘Q 退出后重新打开 Velo')).toBeInTheDocument();

    relaunchMock.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole('button', { name: '我已开启，立即重启 Velo 生效' }));
    expect(relaunchMock).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole('button', { name: '正在重启 Velo…' })).toBeDisabled();
  });

  it('emits fda_permission_granted, switches to granted state, and auto-closes when polling detects grant', async () => {
    vi.useFakeTimers();
    checkFullDiskAccessPermissionMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    render(<FdaGuideWindow />);

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('等待授权')).toBeInTheDocument();
    expect(emitMock).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1200);
      await Promise.resolve();
    });

    expect(emitMock).toHaveBeenCalledWith('fda_permission_granted');
    expect(screen.getByText('已授权 ✓')).toBeInTheDocument();
    expect(screen.getByText('已获得全盘访问权限，Velo 正在自动升级全盘索引')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '完成并关闭' })).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(1600);
      await Promise.resolve();
    });
    expect(invokeMock).toHaveBeenCalledWith('close_fda_guide_window');
  });

  it('re-checks permission on window focus and closes via Escape or close button with fallback', async () => {
    render(<FdaGuideWindow />);

    await waitFor(() => {
      expect(checkFullDiskAccessPermissionMock).toHaveBeenCalledTimes(1);
    });

    checkFullDiskAccessPermissionMock.mockResolvedValueOnce(true);
    fireEvent.focus(window);

    expect(await screen.findByText('已授权 ✓')).toBeInTheDocument();
    expect(emitMock).toHaveBeenCalledWith('fda_permission_granted');

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('close_fda_guide_window');
    });

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'close_fda_guide_window') {
        return Promise.reject(new Error('command missing'));
      }
      return Promise.resolve(null);
    });

    fireEvent.click(screen.getByRole('button', { name: '关闭授权引导窗口' }));
    await waitFor(() => {
      expect(windowCloseMock).toHaveBeenCalledTimes(1);
    });
  });
});
