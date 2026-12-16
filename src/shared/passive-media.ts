const SAFE_INLINE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/apng",
  "image/bmp",
  "image/heic",
  "image/heif",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/tiff",
  "image/jxl",
  "video/mp4",
  "video/mp2t",
  "video/mpeg",
  "video/quicktime",
  "video/ogg",
  "video/x-m4v",
  "video/webm",
]);

export function normalizeMediaType(mimeType: string | undefined): string {
  return mimeType?.split(";", 1)[0]?.trim().toLowerCase() || "application/octet-stream";
}

export function isSafeInlineMediaType(mimeType: string | undefined): boolean {
  return SAFE_INLINE_MEDIA_TYPES.has(normalizeMediaType(mimeType));
}
