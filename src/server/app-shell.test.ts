import { expect, test } from "vite-plus/test";
import { DEFAULT_APPEARANCE } from "@/shared/appearance";
import { appBasePath, manifest, renderAppShell } from "./app-shell";

test("IIS subpath shell supplies router/API base and resolves assets on nested routes", () => {
  const html = renderAppShell(
    '<html><head></head><body><script src="./assets/app.js"></script></body></html>',
    "/batty",
    DEFAULT_APPEARANCE,
  );
  expect(html).toContain('<base href="/batty/">');
  expect(html).toContain('window.__BATTY_BASE_URL__="/batty"');
  expect(appBasePath("/")).toBe("/");
  expect(appBasePath("/batty")).toBe("/batty/");
});

test("shell configuration cannot close the injected script or base attribute", () => {
  const html = renderAppShell("<head></head>", '/x"&</script>', DEFAULT_APPEARANCE);
  expect(html).toContain("&quot;&amp;");
  expect(html).toContain("\\u003c/script>");
  expect(html.match(/<\/script>/g)).toHaveLength(1);
});

test("install metadata follows the chosen identity without changing a subpath app's id", () => {
  const appearance = {
    assistantName: '$& "</title><script>1</script>',
    color: "rose",
    costume: "squid",
  } as const;
  const html = renderAppShell(
    '<head><title>Batty</title><link rel="icon" /><link rel="apple-touch-icon" /><meta name="apple-mobile-web-app-title" content="Batty" /></head>',
    "/work",
    appearance,
  );
  expect(html).toContain(
    "<title>$&amp; &quot;&lt;/title&gt;&lt;script&gt;1&lt;/script&gt;</title>",
  );
  expect(html).toContain('href="./assets/batty/rose-squid-v2-apple.png"');
  expect(html).toContain('href="./assets/batty/rose-squid-v2-96.png"');
  const before = manifest("/work", DEFAULT_APPEARANCE);
  const after = manifest("/work", appearance);
  expect(after).toMatchObject({
    name: appearance.assistantName,
    short_name: appearance.assistantName,
    id: before.id,
    scope: "/work/",
    start_url: "/work/",
  });
  expect(after.icons.every(({ src }) => src.startsWith("/work/assets/batty/rose-squid-v2-"))).toBe(
    true,
  );
  expect(after.icons).not.toEqual(before.icons);
});
