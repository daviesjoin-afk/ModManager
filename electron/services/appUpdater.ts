import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { shell } from 'electron';
import { smartFetch } from './httpClient';
import { compareVersions, normalizeVersion } from '../../shared/version';
import type {
  AppUpdateAssetInfo,
  AppUpdateInfo,
  AppUpdateInstallResult,
  AppUpdateProgress,
} from '../../shared/types';

/**
 * Star_Modmanager 应用本体热更新服务。
 *
 * 设计目标：
 * - 不依赖 electron-updater / latest.yml，直接读取 GitHub Releases API，任何改过源码的 Fork 都能用；
 * - 复用 smartFetch（Windows 系统代理 / Clash / DoH / CF 优选 IP），在国内网络下也能拉到 release 元数据；
 * - 下载支持断点续传 + 多镜像回退（GitHub 直连失败自动走 ghproxy 镜像）；
 * - 装完自动拉起 NSIS 安装包（--updated 模式），安装器会等本进程退出后覆盖文件并重新启动。
 */

const DEFAULT_REPO = 'daviesjoin-afk/ModManager';
const CHECK_CACHE_MS = 15 * 60 * 1000;
const DOWNLOAD_MIRRORS = [
  '',
  'https://ghproxy.net/',
  'https://gh-proxy.com/',
  'https://mirror.ghproxy.com/',
];

export interface AppUpdaterHooks {
  onProgress?: (progress: AppUpdateProgress) => void;
  /** 安装包已拉起，主进程需要在合适时机退出，避免文件被占用 */
  onQuitRequested?: () => void;
}

export interface AppUpdaterOptions {
  userDataDir: string;
  currentVersion: string;
  /** 允许运行时从设置里改写仓库（owner/repo） */
  getRepo?: () => string | undefined;
  hooks?: AppUpdaterHooks;
}

export { compareVersions };

function sanitizeFileName(name: string): string {
  const base = path.basename(name || 'Star_Modmanager-Update.exe');
  return base.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_');
}

function pickAsset(
  assets: Array<{ name?: string; browser_download_url?: string; size?: number }>,
  patterns: RegExp[]
): AppUpdateAssetInfo | undefined {
  for (const pattern of patterns) {
    const hit = assets.find(
      (a) => typeof a.name === 'string' && pattern.test(a.name) && typeof a.browser_download_url === 'string'
    );
    if (hit && hit.name && hit.browser_download_url) {
      return { name: hit.name, url: hit.browser_download_url, size: Number(hit.size) || 0 };
    }
  }
  return undefined;
}

export class AppUpdater {
  private userDataDir: string;
  private currentVersion: string;
  private getRepo: () => string | undefined;
  private hooks: AppUpdaterHooks;
  private cache: { at: number; info: AppUpdateInfo } | null = null;
  private lastInfo: AppUpdateInfo | null = null;
  private progress: AppUpdateProgress = {
    phase: 'idle',
    receivedBytes: 0,
    totalBytes: 0,
    percent: 0,
    speedBytesPerSec: 0,
  };
  private downloading = false;
  private abortController: AbortController | null = null;

  constructor(options: AppUpdaterOptions) {
    this.userDataDir = options.userDataDir;
    this.currentVersion = normalizeVersion(options.currentVersion) || '0.0.0';
    this.getRepo = options.getRepo ?? (() => undefined);
    this.hooks = options.hooks ?? {};
    fs.mkdirSync(this.updateDir, { recursive: true });
  }

  private get updateDir(): string {
    return path.join(this.userDataDir, 'updates');
  }

  getCurrentVersion(): string {
    return this.currentVersion;
  }

  getProgress(): AppUpdateProgress {
    return { ...this.progress };
  }

  private resolveRepo(): string {
    const custom = (this.getRepo() || '').trim();
    if (/^[\w.-]+\/[\w.-]+$/.test(custom)) return custom;
    return DEFAULT_REPO;
  }

  private emitProgress(patch: Partial<AppUpdateProgress>): void {
    this.progress = { ...this.progress, ...patch };
    this.hooks.onProgress?.({ ...this.progress });
  }

  async check(force = false): Promise<AppUpdateInfo> {
    if (!force && this.cache && Date.now() - this.cache.at < CHECK_CACHE_MS) {
      return this.cache.info;
    }

    const repo = this.resolveRepo();
    const checkedAt = new Date().toISOString();
    const base: AppUpdateInfo = {
      currentVersion: this.currentVersion,
      latestVersion: this.currentVersion,
      hasUpdate: false,
      tagName: '',
      releaseName: '',
      releaseNotes: '',
      publishedAt: '',
      htmlUrl: `https://github.com/${repo}/releases`,
      repo,
      checkedAt,
    };

    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Star_Modmanager-Updater',
      'X-GitHub-Api-Version': '2022-11-28',
    };

    const endpoints = [
      `https://api.github.com/repos/${repo}/releases/latest`,
      `https://api.github.com/repos/${repo}/releases?per_page=10`,
    ];

    let payload: unknown = null;
    let lastError = '';
    for (const endpoint of endpoints) {
      try {
        const res = await smartFetch(endpoint, { headers, timeoutMs: 15000 });
        if (res.status === 404) {
          lastError = `更新仓库 ${repo} 暂无 Release 发布`;
          continue;
        }
        if (res.status === 403) {
          lastError = 'GitHub API 访问频率受限，请稍后再试（或配置系统代理）';
          continue;
        }
        if (!res.ok) {
          lastError = `GitHub API 返回 HTTP ${res.status}`;
          continue;
        }
        payload = await res.json();
        break;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    if (!payload) {
      const info: AppUpdateInfo = { ...base, error: lastError || '检查更新失败（网络不可达）' };
      this.cache = { at: Date.now(), info };
      return info;
    }

    const rawList = Array.isArray(payload) ? payload : [payload];
    const release = rawList.find((item) => {
      if (!item || typeof item !== 'object') return false;
      const r = item as { draft?: boolean; prerelease?: boolean; tag_name?: string };
      return !r.draft && !r.prerelease && Boolean(r.tag_name);
    }) as
      | {
          tag_name?: string;
          name?: string;
          body?: string;
          html_url?: string;
          published_at?: string;
          assets?: Array<{ name?: string; browser_download_url?: string; size?: number }>;
        }
      | undefined;

    if (!release || !release.tag_name) {
      const info: AppUpdateInfo = {
        ...base,
        error: lastError || `更新仓库 ${repo} 暂无可用的正式版本 Release`,
      };
      this.cache = { at: Date.now(), info };
      return info;
    }

    const assets = Array.isArray(release.assets) ? release.assets : [];
    const setupAsset = pickAsset(assets, [
      /Setup.*\.exe$/i,
      /Installer.*\.exe$/i,
      /Star_Modmanager.*\.exe$/i,
    ]);
    const portableAsset = pickAsset(assets, [/Portable.*\.exe$/i]);

    const latestVersion = normalizeVersion(release.tag_name || '');
    const info: AppUpdateInfo = {
      ...base,
      latestVersion,
      hasUpdate: compareVersions(latestVersion, this.currentVersion) > 0,
      tagName: release.tag_name || '',
      releaseName: release.name || release.tag_name || '',
      releaseNotes: release.body || '',
      publishedAt: release.published_at || '',
      htmlUrl: release.html_url || base.htmlUrl,
      setupAsset,
      portableAsset,
    };

    this.cache = { at: Date.now(), info };
    this.lastInfo = info;
    return info;
  }

  async download(kind: 'setup' | 'portable' = 'setup'): Promise<AppUpdateProgress> {
    if (this.downloading) {
      throw new Error('已有更新安装包正在下载中，请稍候');
    }

    const info = this.lastInfo ?? (await this.check());
    const asset = kind === 'portable' ? info.portableAsset ?? info.setupAsset : info.setupAsset;
    if (!asset) {
      throw new Error('该版本没有可下载的 Windows 安装包，请前往 Release 页面手动下载');
    }

    const dest = path.join(this.updateDir, sanitizeFileName(asset.name));
    if (fs.existsSync(dest) && asset.size > 0 && fs.statSync(dest).size === asset.size) {
      this.emitProgress({
        phase: 'ready',
        receivedBytes: asset.size,
        totalBytes: asset.size,
        percent: 100,
        speedBytesPerSec: 0,
        assetName: asset.name,
        filePath: dest,
        message: '安装包已下载完成，可直接重新安装',
      });
      return this.getProgress();
    }

    this.downloading = true;
    this.abortController = new AbortController();
    const partPath = `${dest}.part`;

    try {
      let lastError = '';
      let stallCount = 0;
      const partSize = (): number => (fs.existsSync(partPath) ? fs.statSync(partPath).size : 0);
      for (const prefix of DOWNLOAD_MIRRORS) {
        const url = prefix ? `${prefix}${asset.url}` : asset.url;
        // 同一节点最多尝试 2 次：断流/被截断时自动按已有字节 Range 续传
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const before = partSize();
          try {
            await this.streamToFile(url, partPath, asset, this.abortController.signal);
            const downloaded = partSize();
            if (asset.size > 0 && downloaded !== asset.size) {
              throw new Error(`下载不完整（${downloaded}/${asset.size} 字节），正在续传…`);
            }
            lastError = '';
            stallCount = 0;
            break;
          } catch (err) {
            if (this.abortController.signal.aborted) throw err;
            lastError = err instanceof Error ? err.message : String(err);
            const downloaded = partSize();
            if (downloaded > before) stallCount = 0;
            else stallCount += 1;
            let canResume = asset.size > 0 && downloaded > 0 && downloaded < asset.size;
            if (stallCount >= 2) {
              // 连续两次续传没有任何进展（镜像/代理不返回 206 内容）：丢弃残片从头下载
              fs.rmSync(partPath, { force: true });
              stallCount = 0;
              canResume = false;
            }
            this.emitProgress({
              phase: 'downloading',
              message: canResume
                ? `连接中断，正在第 ${attempt + 2} 次断点续传…（${downloaded}/${asset.size}）`
                : `当前节点下载失败，正在切换备用镜像…（${lastError}）`,
            });
            if (!canResume) break;
          }
        }
        if (!lastError) break;
      }
      if (lastError) throw new Error(lastError);

      this.emitProgress({ phase: 'verifying', percent: 100, message: '正在校验安装包完整性…' });
      const finalSize = fs.statSync(partPath).size;
      if (asset.size > 0 && finalSize !== asset.size) {
        fs.rmSync(partPath, { force: true });
        throw new Error(`安装包大小校验失败（期望 ${asset.size} 字节，实际 ${finalSize} 字节）`);
      }
      fs.rmSync(dest, { force: true });
      fs.renameSync(partPath, dest);

      this.emitProgress({
        phase: 'ready',
        receivedBytes: finalSize,
        totalBytes: finalSize || asset.size,
        percent: 100,
        speedBytesPerSec: 0,
        assetName: asset.name,
        filePath: dest,
        message: '安装包已下载完成，可直接重新安装',
      });
      return this.getProgress();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.emitProgress({ phase: 'failed', message: `更新包下载失败：${message}` });
      throw err;
    } finally {
      this.downloading = false;
      this.abortController = null;
    }
  }

  private async streamToFile(
    url: string,
    partPath: string,
    asset: AppUpdateAssetInfo,
    signal: AbortSignal
  ): Promise<void> {
    let start = 0;
    try {
      if (fs.existsSync(partPath)) start = fs.statSync(partPath).size;
    } catch {
      start = 0;
    }
    if (asset.size > 0 && start >= asset.size) {
      fs.rmSync(partPath, { force: true });
      start = 0;
    }

    const baseHeaders: Record<string, string> = {
      'User-Agent': 'Star_Modmanager-Updater',
      Accept: 'application/octet-stream',
    };

    this.emitProgress({
      phase: 'downloading',
      receivedBytes: start,
      totalBytes: asset.size,
      percent: asset.size > 0 ? Math.round((start / asset.size) * 100) : 0,
      speedBytesPerSec: 0,
      assetName: asset.name,
      message: start > 0 ? '正在断点续传更新包…' : '正在下载更新包…',
    });

    let res = await smartFetch(url, {
      headers: start > 0 ? { ...baseHeaders, Range: `bytes=${start}-` } : baseHeaders,
      timeoutMs: 30000,
      signal,
    });
    // 服务端不支持 Range 时从头重新下载
    if (start > 0 && res.status !== 206) {
      fs.rmSync(partPath, { force: true });
      start = 0;
      res = await smartFetch(url, { headers: baseHeaders, timeoutMs: 30000, signal });
    }
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
    }

    const contentLength = Number(res.headers.get('content-length') || 0);
    const total = contentLength > 0 ? contentLength + start : asset.size;
    const out = fs.createWriteStream(partPath, { flags: start > 0 ? 'a' : 'w' });

    let received = start;
    let windowBytes = 0;
    let windowStart = Date.now();
    const reader = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream);

    try {
      for await (const chunk of reader) {
        if (signal.aborted) throw new Error('下载已取消');
        const buf = chunk as Buffer;
        if (!out.write(buf)) {
          await new Promise<void>((resolve) => out.once('drain', () => resolve()));
        }
        received += buf.length;
        windowBytes += buf.length;
        const elapsed = Date.now() - windowStart;
        if (elapsed >= 400) {
          const speed = (windowBytes / elapsed) * 1000;
          this.emitProgress({
            phase: 'downloading',
            receivedBytes: received,
            totalBytes: total,
            percent: total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0,
            speedBytesPerSec: speed,
            assetName: asset.name,
            message: '正在下载更新包…',
          });
          windowBytes = 0;
          windowStart = Date.now();
        }
      }
      await new Promise<void>((resolve, reject) => {
        out.end(() => resolve());
        out.once('error', reject);
      });
      if (total > 0 && received !== total) {
        // 网络中途被掐断时 fetch 可能安静地结束流，这里主动判定为不完整以便断点续传
        throw new Error(`连接提前结束（已接收 ${received}/${total} 字节）`);
      }
    } catch (err) {
      out.destroy();
      throw err;
    }
  }

  cancelDownload(): boolean {
    if (!this.abortController) return false;
    this.abortController.abort(new Error('用户取消下载'));
    this.emitProgress({ phase: 'idle', message: '已取消更新包下载' });
    return true;
  }

  async install(kind: 'setup' | 'portable' = 'setup'): Promise<AppUpdateInstallResult> {
    const info = this.lastInfo ?? (await this.check());
    const asset = kind === 'portable' ? info.portableAsset ?? info.setupAsset : info.setupAsset;
    const fileName = asset ? sanitizeFileName(asset.name) : '';
    const filePath = fileName ? path.join(this.updateDir, fileName) : '';

    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('安装包不存在或尚未下载完成，请先点击「下载更新」');
    }

    try {
      const child = spawn(filePath, ['--updated'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      setTimeout(() => this.hooks.onQuitRequested?.(), 1500);
      return {
        started: true,
        mode: 'installer',
        filePath,
        message: '安装程序已启动，应用将在 2 秒内自动退出以完成覆盖安装，请按向导完成即可。',
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await shell.openPath(this.updateDir);
      return {
        started: false,
        mode: 'folder',
        filePath,
        message: `无法直接启动安装程序（${detail}），已为你打开安装包所在文件夹。`,
      };
    }
  }
}
