import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import { baseUrl } from "@/api/client";

const INDEX_KEY = "@tornado_img_cache_index_v1";
const CACHE_DIR = FileSystem.cacheDirectory ? `${FileSystem.cacheDirectory}img-cache/` : null;
const MAX_FILES = 300;
const MAX_BYTES = 180 * 1024 * 1024; // 180 MB

type CacheEntry = {
  file: string;
  size: number;
  at: number;
};

type CacheIndex = Record<string, CacheEntry>;

const _mem = new Map<string, string>(); // normalizedUrl -> file://...
let _index: CacheIndex = {};
const _inflight = new Map<string, Promise<string>>();
let _hydrated = false;
let _hydratePromise: Promise<void> | null = null;
let _saveTimer: any = null;
let _dirReady = false;

/** 统一规范化图片地址；本地 file/data/content 直接返回 null 表示无需走远程缓存 */
export function normalizeImageUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(file:|data:|content:|asset:|ph:)/i.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/")) return `${baseUrl}${trimmed}`;
  return trimmed;
}

/** 轻量稳定双 32-bit FNV-1a 哈希，避免引入额外加密依赖 */
function hashUrl(url: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xff;
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function pickExt(url: string): string {
  const clean = url.split("?")[0].split("#")[0];
  const m = clean.match(/\.(png|jpe?g|webp|gif|bmp|heic)$/i);
  if (!m) return "jpg";
  const ext = m[1].toLowerCase();
  return ext === "jpeg" ? "jpg" : ext;
}

function filenameFor(url: string): string {
  return `${hashUrl(url)}.${pickExt(url)}`;
}

async function ensureDir(): Promise<boolean> {
  if (!CACHE_DIR) return false;
  if (_dirReady) return true;
  try {
    const info = await FileSystem.getInfoAsync(CACHE_DIR);
    if (!info.exists) {
      await FileSystem.makeDirectoryAsync(CACHE_DIR, { intermediates: true });
    }
    _dirReady = true;
    return true;
  } catch {
    return false;
  }
}

function scheduleSaveIndex() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    AsyncStorage.setItem(INDEX_KEY, JSON.stringify(_index)).catch(() => {});
  }, 800);
}

/** 启动时从磁盘和 AsyncStorage 恢复缓存索引，让后续所有同步查表 0 延迟命中 */
export function hydrateImageCache(): Promise<void> {
  if (_hydrated) return Promise.resolve();
  if (_hydratePromise) return _hydratePromise;
  _hydratePromise = (async () => {
    if (!(await ensureDir()) || !CACHE_DIR) {
      _hydrated = true;
      return;
    }
    try {
      const [rawIndex, diskFiles] = await Promise.all([
        AsyncStorage.getItem(INDEX_KEY).catch(() => null),
        FileSystem.readDirectoryAsync(CACHE_DIR).catch(() => [] as string[]),
      ]);
      const diskSet = new Set(diskFiles);
      const parsed: CacheIndex = rawIndex ? JSON.parse(rawIndex) : {};
      const validIndex: CacheIndex = {};
      for (const [url, entry] of Object.entries(parsed)) {
        if (entry?.file && diskSet.has(entry.file)) {
          validIndex[url] = entry;
          _mem.set(url, `${CACHE_DIR}${entry.file}`);
        }
      }
      _index = validIndex;
      // 顺手清理上次异常遗留的 .tmp 文件
      for (const f of diskFiles) {
        if (f.endsWith(".tmp")) {
          FileSystem.deleteAsync(`${CACHE_DIR}${f}`, { idempotent: true }).catch(() => {});
        }
      }
    } catch {
      _index = {};
    } finally {
      _hydrated = true;
    }
  })();
  return _hydratePromise;
}

/** 同步读取已缓存的本地 file:// 路径（命中时渲染零闪烁、零网络请求） */
export function getCachedImageUriSync(raw?: string | null): string | null {
  const url = normalizeImageUrl(raw);
  if (!url) return raw || null;
  const local = _mem.get(url);
  if (local && _index[url]) {
    _index[url].at = Date.now();
  }
  return local || null;
}

async function pruneIfNeeded() {
  if (!CACHE_DIR) return;
  const entries = Object.entries(_index);
  let totalBytes = 0;
  for (const [, e] of entries) totalBytes += e.size || 0;
  if (entries.length <= MAX_FILES && totalBytes <= MAX_BYTES) return;

  // 按最近使用时间从旧到新淘汰至 80% 水位
  entries.sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
  const targetFiles = Math.floor(MAX_FILES * 0.8);
  const targetBytes = Math.floor(MAX_BYTES * 0.8);
  let count = entries.length;
  for (const [url, entry] of entries) {
    if (count <= targetFiles && totalBytes <= targetBytes) break;
    delete _index[url];
    _mem.delete(url);
    totalBytes -= entry.size || 0;
    count -= 1;
    FileSystem.deleteAsync(`${CACHE_DIR}${entry.file}`, { idempotent: true }).catch(() => {});
  }
  scheduleSaveIndex();
}

/** 确保远程图片已下载到本地缓存目录并返回 file:// URI；并发去重 + 原子写入 */
export async function ensureCachedImage(raw?: string | null): Promise<string | null> {
  const url = normalizeImageUrl(raw);
  if (!url) return raw || null;
  if (!_hydrated) await hydrateImageCache();

  const hit = _mem.get(url);
  if (hit) {
    if (_index[url]) _index[url].at = Date.now();
    return hit;
  }
  if (!CACHE_DIR || !(await ensureDir())) return url;

  const running = _inflight.get(url);
  if (running) return running;

  const task = (async () => {
    const file = filenameFor(url);
    const finalUri = `${CACHE_DIR}${file}`;
    const tmpUri = `${CACHE_DIR}${file}.${Date.now()}.tmp`;
    try {
      // 如果磁盘上已有（例如索引丢失但文件仍在），直接复用
      const existing = await FileSystem.getInfoAsync(finalUri);
      if (existing.exists && (existing as any).size > 0) {
        const size = Number((existing as any).size || 0);
        _mem.set(url, finalUri);
        _index[url] = { file, size, at: Date.now() };
        scheduleSaveIndex();
        return finalUri;
      }

      const res = await FileSystem.downloadAsync(url, tmpUri);
      if (res.status < 200 || res.status >= 300) {
        await FileSystem.deleteAsync(tmpUri, { idempotent: true }).catch(() => {});
        return url;
      }
      const info = await FileSystem.getInfoAsync(tmpUri);
      if (!info.exists || !(info as any).size) {
        await FileSystem.deleteAsync(tmpUri, { idempotent: true }).catch(() => {});
        return url;
      }
      await FileSystem.deleteAsync(finalUri, { idempotent: true }).catch(() => {});
      await FileSystem.moveAsync({ from: tmpUri, to: finalUri });

      const size = Number((info as any).size || 0);
      _mem.set(url, finalUri);
      _index[url] = { file, size, at: Date.now() };
      scheduleSaveIndex();
      pruneIfNeeded().catch(() => {});
      return finalUri;
    } catch {
      await FileSystem.deleteAsync(tmpUri, { idempotent: true }).catch(() => {});
      return url;
    } finally {
      _inflight.delete(url);
    }
  })();

  _inflight.set(url, task);
  return task;
}

/** 本地缓存文件损坏或被系统清理时，移除记录以便回退重新拉取 */
export async function invalidateCachedImage(raw?: string | null): Promise<void> {
  const url = normalizeImageUrl(raw);
  if (!url) return;
  const entry = _index[url];
  delete _index[url];
  _mem.delete(url);
  scheduleSaveIndex();
  if (CACHE_DIR && entry?.file) {
    await FileSystem.deleteAsync(`${CACHE_DIR}${entry.file}`, { idempotent: true }).catch(() => {});
  }
}

/** 后台限流预热常用图片（头像、背景、卡片等），避免同时并发过多请求 */
export function prefetchImages(rawUrls: Array<string | null | undefined>, concurrency = 4): void {
  const urls = Array.from(
    new Set(rawUrls.map((u) => normalizeImageUrl(u)).filter((u): u is string => Boolean(u)))
  );
  if (!urls.length) return;
  (async () => {
    if (!_hydrated) await hydrateImageCache();
    const todo = urls.filter((u) => !_mem.has(u));
    if (!todo.length) return;
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, todo.length) }, async () => {
      while (idx < todo.length) {
        const next = todo[idx++];
        await ensureCachedImage(next).catch(() => {});
      }
    });
    await Promise.all(workers);
  })().catch(() => {});
}

export async function getImageCacheStats(): Promise<{ count: number; bytes: number }> {
  if (!_hydrated) await hydrateImageCache();
  let count = 0;
  let bytes = 0;
  for (const entry of Object.values(_index)) {
    count += 1;
    bytes += entry.size || 0;
  }
  return { count, bytes };
}

export async function clearImageCache(): Promise<void> {
  _mem.clear();
  _index = {};
  if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
  await AsyncStorage.removeItem(INDEX_KEY).catch(() => {});
  if (CACHE_DIR) {
    await FileSystem.deleteAsync(CACHE_DIR, { idempotent: true }).catch(() => {});
    _dirReady = false;
  }
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
