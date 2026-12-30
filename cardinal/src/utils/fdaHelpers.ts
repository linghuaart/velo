export const DEFAULT_VELO_BUNDLE_PATH = '/Applications/Velo.app';
export const COPY_FEEDBACK_DURATION_MS = 2200;

let cachedDragGhostIcon: string | null = null;

export function getVeloDragIconDataUrl(): string | undefined {
  if (cachedDragGhostIcon) {
    return cachedDragGhostIcon;
  }
  if (typeof document === 'undefined') {
    return undefined;
  }
  try {
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const r = 15;
    ctx.beginPath();
    ctx.moveTo(r + 2, 2);
    ctx.lineTo(size - r - 2, 2);
    ctx.quadraticCurveTo(size - 2, 2, size - 2, r + 2);
    ctx.lineTo(size - 2, size - r - 2);
    ctx.quadraticCurveTo(size - 2, size - 2, size - r - 2, size - 2);
    ctx.lineTo(r + 2, size - 2);
    ctx.quadraticCurveTo(2, size - 2, 2, size - r - 2);
    ctx.lineTo(2, r + 2);
    ctx.quadraticCurveTo(2, 2, r + 2, 2);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, 0, size, size);
    grad.addColorStop(0, '#2c3038');
    grad.addColorStop(1, '#111216');
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.fillStyle = '#f2f4f8';
    ctx.beginPath();
    ctx.moveTo(18, 19);
    ctx.lineTo(31, 46);
    ctx.lineTo(35, 46);
    ctx.lineTo(47, 19);
    ctx.lineTo(40.5, 19);
    ctx.lineTo(33, 36.5);
    ctx.lineTo(25, 19);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#ff5a36';
    ctx.beginPath();
    ctx.arc(47, 44, 4.2, 0, Math.PI * 2);
    ctx.fill();

    cachedDragGhostIcon = canvas.toDataURL('image/png');
    return cachedDragGhostIcon;
  } catch {
    return undefined;
  }
}

export async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback for WKWebView environments.
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';

  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}
