"use client";

import type { Locale } from "../i18n/types";

export const COMPRESS_MAX_DIMENSION = 1400;
export const COMPRESS_THRESHOLD_BYTES = 512 * 1024; // 512 KB
export const MAX_RAW_IMAGE_INPUT_BYTES = 40 * 1024 * 1024; // 40 MB pre-compression safety cap

const PRIMARY_QUALITY = 0.86;
const STEPDOWN_QUALITY = 0.74;

export interface SingleImageCompressResult {
  file: File;
  originalBytes: number;
  compressedBytes: number;
  wasCompressed: boolean;
}

export interface BatchImageCompressSummary {
  files: File[];
  compressedCount: number;
  originalTotalBytes: number;
  compressedTotalBytes: number;
}

/**
 * Animated GIFs and vector SVGs must never be rasterized onto a 2D canvas.
 * Compact raster images (`<= 512 KB` AND longest edge `<= 1400px`) also stay untouched.
 */
export function shouldBypassImageCompression(
  mimeType: string,
  sizeBytes: number,
  width: number,
  height: number,
  maxDimension: number = COMPRESS_MAX_DIMENSION,
  thresholdBytes: number = COMPRESS_THRESHOLD_BYTES,
): boolean {
  const normalized = mimeType.toLowerCase();
  if (!normalized.startsWith("image/")) return true;
  if (normalized === "image/gif" || normalized === "image/svg+xml") return true;
  if (width <= 0 || height <= 0) return true;
  return sizeBytes <= thresholdBytes && Math.max(width, height) <= maxDimension;
}

export function computeScaledDimensions(
  width: number,
  height: number,
  maxDimension: number = COMPRESS_MAX_DIMENSION,
): { width: number; height: number; scaled: boolean } {
  const longest = Math.max(width, height);
  if (longest <= maxDimension || longest <= 0) {
    return { width, height, scaled: false };
  }
  const ratio = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
    scaled: true,
  };
}

/**
 * Fast strided transparency check on RGBA pixel buffer.
 * Most Retina screenshots are RGBA PNGs where every pixel has alpha === 255;
 * converting opaque screenshots to JPEG saves 80%~92% while transparent UI assets stay WebP.
 */
export function hasMeaningfulTransparency(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): boolean {
  const totalPixels = Math.min(width * height, Math.floor(rgba.length / 4));
  if (totalPixels <= 0) return false;
  // Check corners and strided interior pixels (~every 7th pixel for <1ms runtime on 1400x1400).
  const stride = Math.max(1, Math.floor(totalPixels / 32000));
  for (let idx = 0; idx < totalPixels; idx += stride) {
    if (rgba[idx * 4 + 3] < 250) return true;
  }
  // Always check last pixel as well.
  if (rgba[(totalPixels - 1) * 4 + 3] < 250) return true;
  return false;
}

export function formatByteSizeShort(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function formatCompressionBadgeText(
  summary: Pick<BatchImageCompressSummary, "compressedCount" | "originalTotalBytes" | "compressedTotalBytes">,
  locale: Locale,
): string | null {
  if (summary.compressedCount <= 0 || summary.compressedTotalBytes >= summary.originalTotalBytes) {
    return null;
  }
  const from = formatByteSizeShort(summary.originalTotalBytes);
  const to = formatByteSizeShort(summary.compressedTotalBytes);
  if (locale === "zh-CN") {
    return summary.compressedCount === 1
      ? `已自动压缩 ${from} → ${to}`
      : `已自动压缩 ${summary.compressedCount} 张图片 ${from} → ${to}`;
  }
  if (locale === "zh-TW") {
    return summary.compressedCount === 1
      ? `已自動壓縮 ${from} → ${to}`
      : `已自動壓縮 ${summary.compressedCount} 張圖片 ${from} → ${to}`;
  }
  if (locale === "ko") {
    return summary.compressedCount === 1
      ? `자동 압축됨 ${from} → ${to}`
      : `${summary.compressedCount}장 자동 압축됨 ${from} → ${to}`;
  }
  return summary.compressedCount === 1
    ? `Compressed ${from} → ${to}`
    : `Compressed ${summary.compressedCount} images ${from} → ${to}`;
}

function replaceExtension(name: string, mimeType: string): string {
  const ext = mimeType === "image/webp" ? ".webp" : mimeType === "image/jpeg" ? ".jpg" : ".png";
  const base = name.replace(/\.[a-zA-Z0-9]{2,5}$/, "") || "screenshot";
  return `${base}${ext}`;
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
    } catch {
      resolve(null);
    }
  });
}

async function decodeImageSource(file: File): Promise<{
  width: number;
  height: number;
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void;
  close: () => void;
} | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        width: bitmap.width,
        height: bitmap.height,
        draw: (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h),
        close: () => bitmap.close(),
      };
    } catch {
      // Fall through to HTMLImageElement loader.
    }
  }
  if (typeof Image === "undefined" || typeof URL === "undefined") return null;
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Image decode failed"));
      el.src = objectUrl;
    });
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
      close: () => URL.revokeObjectURL(objectUrl),
    };
  } catch {
    URL.revokeObjectURL(objectUrl);
    return null;
  }
}

export async function compressSingleComposerImage(file: File): Promise<SingleImageCompressResult> {
  const originalBytes = file.size;
  const mime = file.type.toLowerCase();
  if (!mime.startsWith("image/") || mime === "image/gif" || mime === "image/svg+xml" || typeof document === "undefined") {
    return { file, originalBytes, compressedBytes: originalBytes, wasCompressed: false };
  }

  const decoded = await decodeImageSource(file);
  if (!decoded) {
    return { file, originalBytes, compressedBytes: originalBytes, wasCompressed: false };
  }

  try {
    if (shouldBypassImageCompression(mime, originalBytes, decoded.width, decoded.height)) {
      return { file, originalBytes, compressedBytes: originalBytes, wasCompressed: false };
    }

    const target = computeScaledDimensions(decoded.width, decoded.height, COMPRESS_MAX_DIMENSION);
    const canvas = document.createElement("canvas");
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: mime !== "image/jpeg" });
    if (!ctx) {
      return { file, originalBytes, compressedBytes: originalBytes, wasCompressed: false };
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    decoded.draw(ctx, target.width, target.height);

    let keepAlpha = false;
    if (mime !== "image/jpeg" && mime !== "image/bmp") {
      try {
        const imgData = ctx.getImageData(0, 0, target.width, target.height);
        keepAlpha = hasMeaningfulTransparency(imgData.data, target.width, target.height);
      } catch {
        keepAlpha = mime === "image/png" || mime === "image/webp";
      }
    }

    let encodeCanvas = canvas;
    let outputMime = keepAlpha ? "image/webp" : "image/jpeg";
    if (!keepAlpha && mime !== "image/jpeg") {
      // Composite onto clean white matte before JPEG encoding so sub-pixel anti-aliased edges never turn black.
      const matte = document.createElement("canvas");
      matte.width = target.width;
      matte.height = target.height;
      const mctx = matte.getContext("2d");
      if (mctx) {
        mctx.fillStyle = "#ffffff";
        mctx.fillRect(0, 0, target.width, target.height);
        mctx.drawImage(canvas, 0, 0);
        encodeCanvas = matte;
      }
    }

    let blob = await canvasToBlob(encodeCanvas, outputMime, PRIMARY_QUALITY);
    if (keepAlpha && (!blob || blob.type !== "image/webp")) {
      // Fallback if WebP encoding isn't available on an exotic platform.
      outputMime = "image/png";
      blob = await canvasToBlob(encodeCanvas, outputMime, PRIMARY_QUALITY);
    }
    if (blob && blob.size > COMPRESS_THRESHOLD_BYTES && outputMime !== "image/png") {
      const smaller = await canvasToBlob(encodeCanvas, outputMime, STEPDOWN_QUALITY);
      if (smaller && smaller.size < blob.size) blob = smaller;
    }

    if (!blob) {
      return { file, originalBytes, compressedBytes: originalBytes, wasCompressed: false };
    }

    // Never inflate an image that was already within dimension bounds.
    if (blob.size >= originalBytes && !target.scaled) {
      return { file, originalBytes, compressedBytes: originalBytes, wasCompressed: false };
    }

    const compressedFile = new File([blob], replaceExtension(file.name || "screenshot.png", blob.type || outputMime), {
      type: blob.type || outputMime,
      lastModified: file.lastModified || Date.now(),
    });
    return {
      file: compressedFile,
      originalBytes,
      compressedBytes: compressedFile.size,
      wasCompressed: compressedFile.size < originalBytes || target.scaled,
    };
  } finally {
    decoded.close();
  }
}

export async function compressComposerImages(files: File[]): Promise<BatchImageCompressSummary> {
  const results = await Promise.all(files.map((file) => compressSingleComposerImage(file)));
  let compressedCount = 0;
  let originalTotalBytes = 0;
  let compressedTotalBytes = 0;
  const outFiles: File[] = [];
  for (const res of results) {
    outFiles.push(res.file);
    if (res.wasCompressed && res.compressedBytes < res.originalBytes) {
      compressedCount += 1;
      originalTotalBytes += res.originalBytes;
      compressedTotalBytes += res.compressedBytes;
    }
  }
  return {
    files: outFiles,
    compressedCount,
    originalTotalBytes,
    compressedTotalBytes,
  };
}
