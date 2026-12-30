import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PreferencesOverlay } from '../PreferencesOverlay';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('../ThemeSwitcher', () => ({
  __esModule: true,
  default: () => <div data-testid="theme-switcher" />,
}));

vi.mock('../LanguageSwitcher', () => ({
  __esModule: true,
  default: () => <div data-testid="language-switcher" />,
}));

const baseProps = {
  open: true,
  onClose: vi.fn(),
  sortThreshold: 200,
  defaultSortThreshold: 100,
  onSortThresholdChange: vi.fn(),
  trayIconEnabled: false,
  onTrayIconEnabledChange: vi.fn(),
  watchRoot: '/old/root',
  defaultWatchRoot: '/default/root',
  ignorePaths: ['/ignore/a', '/ignore/b'],
  defaultIgnorePaths: ['/default/ignore'],
  includePaths: ['/include/a'],
  defaultIncludePaths: [] as string[],
  onReset: vi.fn(),
  themeResetToken: 0,
  onWatchConfigChange: vi.fn(),
};

describe('PreferencesOverlay', () => {
  it('saves watch root updates via onWatchConfigChange', () => {
    const onWatchConfigChange = vi.fn();
    render(<PreferencesOverlay {...baseProps} onWatchConfigChange={onWatchConfigChange} />);

    const watchRootInput = screen.getByLabelText('watchRoot.label');
    fireEvent.change(watchRootInput, { target: { value: '/new/root' } });

    fireEvent.click(screen.getByText('preferences.save'));

    expect(onWatchConfigChange).toHaveBeenCalledWith({
      watchRoot: '/new/root',
      ignorePaths: baseProps.ignorePaths,
      includePaths: baseProps.includePaths,
    });
  });

  it('saves ignore path updates via onWatchConfigChange', () => {
    const onWatchConfigChange = vi.fn();
    render(<PreferencesOverlay {...baseProps} onWatchConfigChange={onWatchConfigChange} />);

    const ignorePathsInput = screen.getByLabelText('ignorePaths.label');
    fireEvent.change(ignorePathsInput, { target: { value: '/tmp/one\n/tmp/two' } });

    fireEvent.click(screen.getByText('preferences.save'));

    expect(onWatchConfigChange).toHaveBeenCalledWith({
      watchRoot: baseProps.watchRoot,
      ignorePaths: ['/tmp/one', '/tmp/two'],
      includePaths: baseProps.includePaths,
    });
  });

  it('saves include path updates via onWatchConfigChange', () => {
    const onWatchConfigChange = vi.fn();
    render(<PreferencesOverlay {...baseProps} onWatchConfigChange={onWatchConfigChange} />);

    const includePathsInput = screen.getByLabelText('includePaths.label');
    fireEvent.change(includePathsInput, {
      target: { value: '/Volumes/media\n/Volumes/work' },
    });

    fireEvent.click(screen.getByText('preferences.save'));

    expect(onWatchConfigChange).toHaveBeenCalledWith({
      watchRoot: baseProps.watchRoot,
      ignorePaths: baseProps.ignorePaths,
      includePaths: ['/Volumes/media', '/Volumes/work'],
    });
  });

  it('blocks save when an include path is not absolute', () => {
    const onWatchConfigChange = vi.fn();
    render(<PreferencesOverlay {...baseProps} onWatchConfigChange={onWatchConfigChange} />);

    const includePathsInput = screen.getByLabelText('includePaths.label');
    fireEvent.change(includePathsInput, { target: { value: 'relative/path' } });

    const saveButton = screen.getByText('preferences.save') as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
    fireEvent.click(saveButton);
    expect(onWatchConfigChange).not.toHaveBeenCalled();
  });

  it('resets inputs to defaults before invoking onReset', () => {
    const onReset = vi.fn();
    const onWatchConfigChange = vi.fn();
    const onSortThresholdChange = vi.fn();
    render(
      <PreferencesOverlay
        {...baseProps}
        onReset={onReset}
        onWatchConfigChange={onWatchConfigChange}
        onSortThresholdChange={onSortThresholdChange}
      />,
    );

    fireEvent.click(screen.getByText('preferences.reset'));

    expect(screen.getByLabelText('preferences.sortingLimit.label')).toHaveValue(
      String(baseProps.defaultSortThreshold),
    );
    expect(screen.getByLabelText('watchRoot.label')).toHaveValue(baseProps.defaultWatchRoot);
    expect(screen.getByLabelText('ignorePaths.label')).toHaveValue(
      baseProps.defaultIgnorePaths.join('\n'),
    );
    expect(screen.getByLabelText('includePaths.label')).toHaveValue(
      baseProps.defaultIncludePaths.join('\n'),
    );
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onSortThresholdChange).not.toHaveBeenCalled();
    expect(onWatchConfigChange).not.toHaveBeenCalled();
  });

  it('applies staged reset values when saved', () => {
    const onWatchConfigChange = vi.fn();
    const onSortThresholdChange = vi.fn();
    render(
      <PreferencesOverlay
        {...baseProps}
        onWatchConfigChange={onWatchConfigChange}
        onSortThresholdChange={onSortThresholdChange}
      />,
    );

    fireEvent.click(screen.getByText('preferences.reset'));
    fireEvent.click(screen.getByText('preferences.save'));

    expect(onSortThresholdChange).toHaveBeenCalledWith(baseProps.defaultSortThreshold);
    expect(onWatchConfigChange).toHaveBeenCalledWith({
      watchRoot: baseProps.defaultWatchRoot,
      ignorePaths: baseProps.defaultIgnorePaths,
      includePaths: baseProps.defaultIncludePaths,
    });
  });

  it('closes preferences on Escape while editing a field', () => {
    const onClose = vi.fn();
    render(<PreferencesOverlay {...baseProps} onClose={onClose} />);

    const includePathsInput = screen.getByLabelText('includePaths.label');
    fireEvent.change(includePathsInput, { target: { value: '/tmp/changed' } });
    fireEvent.keyDown(includePathsInput, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('switches layout mode between workbench and launcher', () => {
    const onLayoutModeChange = vi.fn();
    render(
      <PreferencesOverlay
        {...baseProps}
        layoutMode="workbench"
        onLayoutModeChange={onLayoutModeChange}
      />,
    );

    fireEvent.click(screen.getByText('velo.preferences.general.layoutLauncher'));
    expect(onLayoutModeChange).toHaveBeenCalledWith('launcher');
  });

  it('toggles clean mode and launcher hotkey preference without MCP section', () => {
    const onCleanModeEnabledChange = vi.fn();
    const onLaunchInLauncherModeChange = vi.fn();
    render(
      <PreferencesOverlay
        {...baseProps}
        cleanModeEnabled={true}
        onCleanModeEnabledChange={onCleanModeEnabledChange}
        launchInLauncherMode={false}
        onLaunchInLauncherModeChange={onLaunchInLauncherModeChange}
      />,
    );

    const cleanToggle = screen.getByLabelText('velo.preferences.search.cleanModeTitle');
    fireEvent.click(cleanToggle);
    expect(onCleanModeEnabledChange).toHaveBeenCalledWith(false);

    const launcherToggle = screen.getByLabelText(
      'velo.preferences.general.launchInLauncherModeTitle',
    );
    fireEvent.click(launcherToggle);
    expect(onLaunchInLauncherModeChange).toHaveBeenCalledWith(true);

    expect(screen.queryByText('velo.preferences.mcp.title')).toBeNull();
  });

  it('renders the optional AI Multimodal settings section when aiSectionProps is provided', () => {
    render(
      <PreferencesOverlay
        {...baseProps}
        aiSectionProps={{
          config: {
            enabled: false,
            mirror: 'huggingface',
            custom_llama_path: null,
            indexed_folders: [],
            excluded_patterns: [],
            code_folders: [],
            enable_ocr: true,
            enable_media_audio_video: true,
            mrl_dim: 768,
            idle_unload_secs: 120,
          },
          status: null,
          downloadProgress: null,
          indexProgress: null,
          onToggleEnabled: vi.fn(),
          onUpdateConfig: vi.fn(),
          onDownloadModels: vi.fn(),
          onCancelDownload: vi.fn(),
          onDeleteModels: vi.fn(),
          onPickFolders: vi.fn().mockResolvedValue([]),
          onStartIndex: vi.fn(),
          onPauseIndex: vi.fn(),
          onResumeIndex: vi.fn(),
          onCancelIndex: vi.fn(),
          onClearIndex: vi.fn(),
        }}
      />,
    );

    expect(screen.getByText(/启用 AI 多模态语义扩展/)).toBeInTheDocument();
  });

  it('renders Full Disk Access card in denied mode and triggers guide callback', () => {
    const onOpenFullDiskAccessGuide = vi.fn();
    render(
      <PreferencesOverlay
        {...baseProps}
        fullDiskAccessStatus="denied"
        onOpenFullDiskAccessGuide={onOpenFullDiskAccessGuide}
      />,
    );

    expect(screen.getByText('完全磁盘访问权限')).toBeInTheDocument();
    expect(screen.getByText('个人目录模式')).toBeInTheDocument();
    expect(
      screen.getByText(
        '当前仅检索个人目录；AI 语义搜无需此权限。授权后可解锁全盘与微信 / 企微 / 飞书文件。',
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '去开启全盘权限' }));
    expect(onOpenFullDiskAccessGuide).toHaveBeenCalledTimes(1);
  });

  it('renders Full Disk Access card in granted mode without action button', () => {
    const onOpenFullDiskAccessGuide = vi.fn();
    render(
      <PreferencesOverlay
        {...baseProps}
        fullDiskAccessStatus="granted"
        onOpenFullDiskAccessGuide={onOpenFullDiskAccessGuide}
      />,
    );

    expect(screen.getByText('完全磁盘访问权限')).toBeInTheDocument();
    expect(screen.getByText('已授权 · 全盘与聊天文件可用')).toBeInTheDocument();
    expect(
      screen.getByText('已解锁全盘文件及微信 / 企微 / 飞书文件极速检索。'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '去开启全盘权限' })).toBeNull();
  });
});
