export const DEFAULT_ASSISTANT_NAME = "Batty";
export const DEFAULT_APP_COLOR = "neutral";

export const APP_COLOR_OPTIONS = [
  { id: "neutral", label: "Neutral", light: "#ffffff", dark: "#172128", edge: "#5cb5b6" },
  { id: "blue", label: "Blue", light: "#eaf2ff", dark: "#172640", edge: "#528ee3" },
  { id: "teal", label: "Teal", light: "#e5f5f1", dark: "#12332f", edge: "#2ca68f" },
  { id: "green", label: "Green", light: "#edf6e7", dark: "#203321", edge: "#76b361" },
  { id: "amber", label: "Amber", light: "#fff3d6", dark: "#392a13", edge: "#e7a63c" },
  { id: "rose", label: "Rose", light: "#fbecef", dark: "#3a2028", edge: "#df778f" },
  { id: "violet", label: "Violet", light: "#f2edff", dark: "#2b2340", edge: "#9274db" },
] as const;

export const COSTUMES = [
  { id: "none", label: "None" },
  { id: "roy", label: "Roy" },
  { id: "top-hat", label: "Top hat" },
  { id: "squid", label: "Squid" },
  { id: "shades", label: "Shades" },
] as const;

export type AppColor = (typeof APP_COLOR_OPTIONS)[number]["id"];
export type Costume = (typeof COSTUMES)[number]["id"];

export interface AppAppearance {
  assistantName: string;
  color: AppColor;
  costume: Costume;
}

export const DEFAULT_APPEARANCE: AppAppearance = {
  assistantName: DEFAULT_ASSISTANT_NAME,
  color: DEFAULT_APP_COLOR,
  costume: "none",
};

export function legacyAssistantName(appTitle?: string, pushTitle?: string) {
  const title = appTitle?.trim();
  return title && title !== DEFAULT_ASSISTANT_NAME
    ? title
    : pushTitle?.trim() || DEFAULT_ASSISTANT_NAME;
}

export function appColorOption(color: AppColor): (typeof APP_COLOR_OPTIONS)[number] {
  return APP_COLOR_OPTIONS.find((option) => option.id === color)!;
}

export const ICON_VARIANTS = [
  "96",
  "hdr",
  "192",
  "512",
  "apple",
  "dock",
  "maskable",
  "sleep",
] as const;
export type IconVariant = (typeof ICON_VARIANTS)[number];

export function iconPath(
  { color, costume }: Pick<AppAppearance, "color" | "costume">,
  variant: IconVariant,
) {
  const artwork = costume === "top-hat" || costume === "squid" ? `${costume}-v3` : costume;
  return `assets/batty/${color}-${artwork}-${variant}.${variant === "sleep" ? "webp" : "png"}`;
}
