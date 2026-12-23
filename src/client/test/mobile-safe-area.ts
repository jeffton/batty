import type { Browser, Page } from "playwright-core";

export const iphoneSafeAreaLayouts = [
  {
    orientation: "portrait",
    viewport: { width: 390, height: 844 },
    insets: { top: 47, bottom: 34, left: 0, right: 0 },
  },
  {
    orientation: "landscape",
    viewport: { width: 844, height: 390 },
    insets: { top: 0, bottom: 21, left: 47, right: 47 },
  },
] as const;

export async function newIPhonePage(
  browser: Browser,
  { viewport, insets }: (typeof iphoneSafeAreaLayouts)[number],
): Promise<Page> {
  const page = await browser.newPage({ viewport, isMobile: true, hasTouch: true });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
  return page;
}
