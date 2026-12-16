import { appColorOption, iconPath, type AppAppearance } from "@/shared/appearance";

export function appBasePath(baseUrl: string): string {
  return baseUrl === "/" ? "/" : `${baseUrl}/`;
}

function htmlText(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function renderAppShell(html: string, baseUrl: string, appearance: AppAppearance): string {
  const base = htmlText(appBasePath(baseUrl));
  const value = JSON.stringify(baseUrl).replaceAll("<", "\\u003c");
  const name = htmlText(appearance.assistantName);
  return html
    .replace(
      "<head>",
      () => `<head><base href="${base}"><script>window.__BATTY_BASE_URL__=${value}</script>`,
    )
    .replace('rel="icon"', () => `rel="icon" href="./${iconPath(appearance, "96")}"`)
    .replace(
      'rel="apple-touch-icon"',
      () => `rel="apple-touch-icon" href="./${iconPath(appearance, "apple")}"`,
    )
    .replace('content="Batty"', () => `content="${name}"`)
    .replace("<title>Batty</title>", () => `<title>${name}</title>`);
}

export function manifest(baseUrl: string, appearance: AppAppearance, userAgent?: string) {
  const base = appBasePath(baseUrl);
  const theme = appColorOption(appearance.color);
  return {
    id: base,
    name: appearance.assistantName,
    short_name: appearance.assistantName,
    display: "standalone",
    start_url: base,
    scope: base,
    theme_color: theme.light,
    background_color: theme.light,
    icons: [
      { src: base + iconPath(appearance, "192"), sizes: "192x192", type: "image/png" },
      { src: base + iconPath(appearance, "512"), sizes: "512x512", type: "image/png" },
      {
        src: base + iconPath(appearance, userAgent?.includes("Macintosh") ? "dock" : "maskable"),
        sizes: "1024x1024",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
