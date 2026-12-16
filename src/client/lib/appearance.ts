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
  document.title = appearance.assistantName;
  document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-title"]')!.content =
    appearance.assistantName;
  document.querySelector<HTMLLinkElement>('link[rel="icon"]')!.href = logoUrl(appearance, "96");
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
