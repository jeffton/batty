import { isSafeInlineMediaType } from "@/shared/passive-media";

export function fileThumbnailUrl(url: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}preview=1`;
}

export function imageViewerUrl(file: { mimeType: string }, url: string): string {
  return isSafeInlineMediaType(file.mimeType) ? url : fileThumbnailUrl(url);
}
