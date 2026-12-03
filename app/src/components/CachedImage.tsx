import { useEffect, useState } from "react";
import { Image, ImageBackground, type ImageBackgroundProps, type ImageProps } from "react-native";
import {
  ensureCachedImage,
  getCachedImageUriSync,
  invalidateCachedImage,
  normalizeImageUrl,
} from "@/cache/imageCache";

export type ImageCachePolicy = "disk" | "read-only" | "none";

/**
 * 解析远程图片地址：
 * - "disk"（默认）：命中本地磁盘缓存同步返回 file://，未命中则后台下载落盘
 * - "read-only"：仅当本地已有缓存时读 file://，不主动写入磁盘（适合历史聊天图/画廊）
 * - "none"：完全不走本地磁盘缓存
 */
export function useCachedImageUri(rawUri?: string | null, policy: ImageCachePolicy = "disk") {
  const remote = normalizeImageUrl(rawUri);
  const initialLocal = rawUri && policy !== "none" ? getCachedImageUriSync(rawUri) : null;
  const [uri, setUri] = useState<string | null>(initialLocal || remote || rawUri || null);
  const [isLocal, setIsLocal] = useState<boolean>(Boolean(initialLocal && initialLocal.startsWith("file:")));

  useEffect(() => {
    if (!rawUri) {
      setUri(null);
      setIsLocal(false);
      return;
    }
    const fallback = normalizeImageUrl(rawUri) || rawUri;
    if (policy === "none") {
      setUri(fallback);
      setIsLocal(fallback.startsWith("file:"));
      return;
    }
    const syncHit = getCachedImageUriSync(rawUri);
    if (syncHit) {
      setUri(syncHit);
      setIsLocal(syncHit.startsWith("file:"));
      return;
    }
    setUri(fallback);
    setIsLocal(fallback.startsWith("file:"));
    if (policy !== "disk" || !normalizeImageUrl(rawUri)) return;

    let cancelled = false;
    ensureCachedImage(rawUri).then((localUri) => {
      if (!cancelled && localUri && localUri.startsWith("file:")) {
        setUri(localUri);
        setIsLocal(true);
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [rawUri, policy]);

  const handleError = () => {
    // 若本地缓存文件意外丢失，清理失效索引并回退远端 URL 重拉
    if (isLocal && remote) {
      invalidateCachedImage(remote).catch(() => {});
      setUri(remote);
      setIsLocal(false);
    }
  };

  return { uri, isLocal, handleError };
}

function extractUri(source: ImageProps["source"]): string | null {
  if (!source || typeof source === "number" || Array.isArray(source)) return null;
  return typeof source.uri === "string" ? source.uri : null;
}

export function CachedImage({
  source,
  onError,
  cachePolicy = "disk",
  ...rest
}: ImageProps & { cachePolicy?: ImageCachePolicy }) {
  const rawUri = extractUri(source);
  const { uri, handleError } = useCachedImageUri(rawUri, cachePolicy);
  const resolvedSource =
    rawUri && uri && source && typeof source === "object" && !Array.isArray(source)
      ? { ...source, uri }
      : source;

  return (
    <Image
      {...rest}
      source={resolvedSource}
      onError={(e) => {
        handleError();
        onError?.(e);
      }}
    />
  );
}

export function CachedImageBackground({
  source,
  onError,
  cachePolicy = "disk",
  ...rest
}: ImageBackgroundProps & { cachePolicy?: ImageCachePolicy }) {
  const rawUri = extractUri(source);
  const { uri, handleError } = useCachedImageUri(rawUri, cachePolicy);
  const resolvedSource =
    rawUri && uri && source && typeof source === "object" && !Array.isArray(source)
      ? { ...source, uri }
      : source;

  return (
    <ImageBackground
      {...rest}
      source={resolvedSource}
      onError={(e) => {
        handleError();
        onError?.(e);
      }}
    />
  );
}
