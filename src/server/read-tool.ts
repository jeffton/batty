import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";

export function createBattyReadTool(cwd: string) {
  return {
    ...createReadToolDefinition(cwd, { uncappedRanges: true }),
    description:
      "Read a text file or image (JPG, PNG, GIF, WebP, BMP). Images are returned to the model for inspection, not attached to replies. Text is truncated to 2000 lines or 50KB by default; use offset and limit to read more. In codemode, read returns text only; image reads return a text note and automatically forward the image to the model. Do not wrap read in image().",
  };
}
