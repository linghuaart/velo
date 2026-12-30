import { defaultWindowIcon } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { Image } from '@tauri-apps/api/image';
import { Menu, MenuItem, PredefinedMenuItem } from '@tauri-apps/api/menu';
import { TrayIcon, type TrayIconOptions } from '@tauri-apps/api/tray';
import i18n, { ensureLocaleLoaded } from './i18n/config';
import { getStoredQuickLaunchShortcut } from './utils/globalShortcuts';

const TRAY_ID = 'velo.tray';
const TRAY_ICON_SIZE = 44;

let trayInitPromise: Promise<void> | null = null;
let trayIcon: TrayIcon | null = null;

export function initializeTray(): Promise<void> {
  if (!trayInitPromise) {
    trayInitPromise = createTray().catch((error) => {
      console.error('Failed to initialize Velo tray', error);
      trayInitPromise = null;
    });
  }

  return trayInitPromise;
}

export async function setTrayEnabled(enabled: boolean): Promise<void> {
  await invoke('set_tray_activation_policy', { enabled }).catch((error) => {
    console.error('Failed to update activation policy', error);
  });

  if (enabled) {
    await initializeTray();
    return;
  }

  const pendingInit = trayInitPromise;
  trayInitPromise = null;

  await pendingInit?.catch(() => {});

  const current = trayIcon;
  trayIcon = null;

  await Promise.allSettled([current?.close(), TrayIcon.removeById(TRAY_ID)]);
}

export async function refreshTrayMenu(): Promise<void> {
  if (!trayIcon) {
    return;
  }
  await ensureLocaleLoaded(i18n.language);
  try {
    const openItem = await MenuItem.new({
      id: 'tray.open',
      text: i18n.t('tray.open'),
      accelerator: getStoredQuickLaunchShortcut(),
      action: () => {
        void activateMainWindow();
      },
    });
    const menu = await Menu.new({
      items: [
        openItem,
        await PredefinedMenuItem.new({ item: 'Separator' }),
        await PredefinedMenuItem.new({ item: 'Quit', text: i18n.t('tray.quit') }),
      ],
    });
    await trayIcon.setMenu(menu);
  } catch (error) {
    console.error('Failed to refresh Velo tray menu', error);
  }
}

/**
 * Renders Velo's monochrome geometric V + speed-arc menu bar silhouette
 * matching `src-tauri/icons/tray-template.png` directly to raw RGBA bytes
 * so Tauri can construct a native template Image without requiring `image-png`.
 */
async function createTrayTemplateIcon(): Promise<Image | null> {
  if (typeof document === 'undefined') {
    return null;
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = TRAY_ICON_SIZE;
    canvas.height = TRAY_ICON_SIZE;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return null;
    }

    ctx.clearRect(0, 0, TRAY_ICON_SIZE, TRAY_ICON_SIZE);

    // Optical speed arc (center 22, 20.9, radius 15.6 matching SVG arc M 12.6 8.4 A 15.6 15.6 0 0 1 31.4 8.4)
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 2.6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(22, 20.9, 15.6, -Math.PI / 2 - 0.646, -Math.PI / 2 + 0.646);
    ctx.stroke();

    // Precision geometric V silhouette
    ctx.fillStyle = '#000000';
    ctx.beginPath();
    ctx.moveTo(7.2, 13.0);
    ctx.lineTo(14.0, 13.0);
    ctx.quadraticCurveTo(15.1, 13.0, 15.6, 14.0);
    ctx.lineTo(22.0, 26.8);
    ctx.lineTo(28.4, 14.0);
    ctx.quadraticCurveTo(28.9, 13.0, 30.0, 13.0);
    ctx.lineTo(36.8, 13.0);
    ctx.quadraticCurveTo(38.4, 13.0, 37.6, 14.5);
    ctx.lineTo(23.4, 37.6);
    ctx.quadraticCurveTo(22.0, 39.8, 20.6, 37.6);
    ctx.lineTo(6.4, 14.5);
    ctx.quadraticCurveTo(5.6, 13.0, 7.2, 13.0);
    ctx.closePath();
    ctx.fill();

    const imageData = ctx.getImageData(0, 0, TRAY_ICON_SIZE, TRAY_ICON_SIZE);
    const rgba = new Uint8Array(
      imageData.data.buffer,
      imageData.data.byteOffset,
      imageData.data.byteLength,
    );
    return await Image.new(rgba, TRAY_ICON_SIZE, TRAY_ICON_SIZE);
  } catch (error) {
    console.warn('Failed to render Velo tray template icon, falling back to app icon', error);
    return null;
  }
}

async function createTray(): Promise<void> {
  const openItem = await MenuItem.new({
    id: 'tray.open',
    text: i18n.t('tray.open'),
    accelerator: getStoredQuickLaunchShortcut(),
    action: () => {
      void activateMainWindow();
    },
  });
  const menu = await Menu.new({
    items: [
      openItem,
      await PredefinedMenuItem.new({ item: 'Separator' }),
      await PredefinedMenuItem.new({ item: 'Quit', text: i18n.t('tray.quit') }),
    ],
  });
  const templateIcon = await createTrayTemplateIcon();
  const options: TrayIconOptions = {
    id: TRAY_ID,
    tooltip: 'Velo',
    icon: templateIcon ?? (await defaultWindowIcon()) ?? undefined,
    iconAsTemplate: templateIcon !== null,
    menu,
  };

  trayIcon = await TrayIcon.new(options);
}

async function activateMainWindow(): Promise<void> {
  await invoke('activate_main_window');
}
