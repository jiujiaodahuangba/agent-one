import { app, BrowserWindow, screen } from 'electron';
import path from 'node:path';
import type { ResolvedTheme, ToastPayload } from '../shared/types';

class ToastCountdown {
  private timer: NodeJS.Timeout | null = null;
  private remainingMs = 0;
  private startedAt = 0;
  private paused = false;

  constructor(private readonly onExpire: () => void) {}

  start(durationMs: number): void {
    this.cancel();
    this.remainingMs = durationMs;
    this.paused = false;
    this.arm();
  }

  pause(): void {
    if (this.paused || !this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.remainingMs = Math.max(0, this.remainingMs - (Date.now() - this.startedAt));
    this.paused = true;
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.remainingMs <= 0) {
      this.onExpire();
      return;
    }
    this.arm();
  }

  cancel(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.remainingMs = 0;
    this.paused = false;
  }

  private arm(): void {
    this.startedAt = Date.now();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.onExpire();
    }, this.remainingMs);
  }
}

export class ToastManager {
  private win: BrowserWindow | null = null;
  private pendingPayload: ToastPayload | null = null;
  private ready = false;
  private countdown = new ToastCountdown(() => this.hide());

  private getToastUrl(): { type: 'url' | 'file'; target: string } {
    if (!app.isPackaged && process.env.VITE_DEV_SERVER_URL) {
      return { type: 'url', target: `${process.env.VITE_DEV_SERVER_URL.replace(/\/$/, '')}/toast.html` };
    }
    return { type: 'file', target: path.join(__dirname, '..', '..', 'dist', 'toast.html') };
  }

  private positionBottomRight(win: BrowserWindow, width: number, height: number): void {
    const workArea = screen.getPrimaryDisplay().workArea;
    const x = Math.round(workArea.x + workArea.width - width - 12);
    const y = Math.round(workArea.y + workArea.height - height - 12);
    win.setBounds({ x, y, width, height });
  }

  show(payload: ToastPayload): void {
    this.pendingPayload = payload;
    // Unified fixed dimensions across all desktop toast kinds (card inner area: 384 x 232)
    const width = 408;
    const height = 256;

    this.countdown.cancel();

    if (!this.win || this.win.isDestroyed()) {
      this.ready = false;
      this.win = new BrowserWindow({
        width,
        height,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        resizable: false,
        movable: true,
        minimizable: false,
        maximizable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        show: false,
        focusable: true,
        hasShadow: false,
        webPreferences: {
          preload: path.join(__dirname, '..', 'preload', 'index.js'),
          contextIsolation: true,
          nodeIntegration: false,
        },
      });

      this.win.setAlwaysOnTop(true, 'screen-saver');
      this.positionBottomRight(this.win, width, height);

      const src = this.getToastUrl();
      if (src.type === 'url') {
        void this.win.loadURL(src.target);
      } else {
        void this.win.loadFile(src.target);
      }

      this.win.on('closed', () => {
        this.win = null;
        this.ready = false;
        this.countdown.cancel();
      });
    } else {
      this.positionBottomRight(this.win, width, height);
      if (this.ready) this.deliverPayload();
    }
  }

  updateTheme(theme: ResolvedTheme): void {
    if (this.pendingPayload) {
      this.pendingPayload = { ...this.pendingPayload, theme };
    }
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send('agenti:themeUpdated', theme);
    }
  }

  /**
   * Silently updates the currently displayed/pending toast payload matching `id`
   * without re-playing notification sounds or stealing focus.
   */
  updateIfCurrent(id: string, patch: Partial<ToastPayload>): void {
    if (!this.pendingPayload || this.pendingPayload.id !== id) return;
    this.pendingPayload = { ...this.pendingPayload, ...patch };
    if (this.win && !this.win.isDestroyed() && this.ready) {
      this.win.webContents.send('agenti:toastPayload', this.pendingPayload);
    }
  }

  markReady(): void {
    this.ready = true;
    this.deliverPayload();
  }

  setPaused(paused: boolean): void {
    if (paused) this.countdown.pause();
    else this.countdown.resume();
  }

  private deliverPayload(): void {
    if (!this.win || this.win.isDestroyed() || !this.pendingPayload) return;
    this.win.webContents.send('agenti:toastPayload', this.pendingPayload);
    this.win.showInactive();
    this.win.setAlwaysOnTop(true, 'screen-saver');

    // Approval toasts stay up until dismissed or decided; other toasts respect durationSeconds
    if (this.pendingPayload.kind === 'approval') {
      this.countdown.cancel();
      return;
    }
    const rawSec =
      typeof this.pendingPayload.durationSeconds === 'number'
        ? this.pendingPayload.durationSeconds
        : 60;
    if (rawSec <= 0) {
      this.countdown.cancel();
    } else {
      const sec = Math.max(5, Math.min(600, rawSec));
      this.countdown.start((sec + 2) * 1000);
    }
  }

  hide(): void {
    this.countdown.cancel();
    if (this.win && !this.win.isDestroyed()) {
      this.win.hide();
    }
  }

  destroy(): void {
    this.countdown.cancel();
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
  }
}
