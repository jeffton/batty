import {
  appColorOption,
  iconPath,
  type AppAppearance,
  type IconVariant,
} from "@/shared/appearance";
import { withBaseUrl } from "./base-url";

export function logoUrl(
  appearance: Pick<AppAppearance, "color" | "costume">,
  variant: IconVariant,
) {
  return withBaseUrl("/" + iconPath(appearance, variant));
}

export function applyAppAppearance(appearance: AppAppearance): void {
  const color = appColorOption(appearance.color);
  const root = document.documentElement;

  root.style.setProperty("--color-instance-light", color.light);
  root.style.setProperty("--color-instance-dark", color.dark);
  const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')!;
  const icon = logoUrl(appearance, "96");
  if (
    document.title !== appearance.assistantName ||
    favicon.href !== new URL(icon, document.baseURI).href
  ) {
    // Chromium keeps the parsed install manifest for the lifetime of the link element.
    const manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"]')!;
    manifest.replaceWith(manifest.cloneNode());
  }
  document.title = appearance.assistantName;
  document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-title"]')!.content =
    appearance.assistantName;
  favicon.href = icon;
  document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')!.href = logoUrl(
    appearance,
    "apple",
  );

  const lightThemeColor = document.querySelector<HTMLMetaElement>(
    'meta[name="theme-color"][media="(prefers-color-scheme: light)"]',
  );
  const darkThemeColor = document.querySelector<HTMLMetaElement>(
    'meta[name="theme-color"][media="(prefers-color-scheme: dark)"]',
  );
  lightThemeColor!.content = color.light;
  darkThemeColor!.content = color.dark;
}
