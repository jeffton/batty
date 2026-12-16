import assert from "node:assert/strict";
import sharp from "sharp";

export async function verifyAssistantIcons(baseUrl, get, call) {
  const base = baseUrl === "/" ? "/" : baseUrl + "/";
  const fixture = [
    ["neutral", "none"],
    ["rose", "roy"],
    ["blue", "top-hat", "top-hat-v3"],
    ["violet", "squid", "squid-v3"],
    ["teal", "shades"],
  ];
  const seen = new Set();
  for (const [color, costume, artwork = costume] of fixture) {
    const assistantName = "Test & " + costume;
    const appearance = { assistantName, color, costume };
    assert.deepEqual((await call("settings.appearance", appearance)).appearance, appearance);
    const response = await get("/manifest.webmanifest");
    assert.match(response.headers.get("content-type"), /^application\/manifest\+json/);
    assert.equal(response.headers.get("cache-control"), "no-cache");
    const manifest = await response.json();
    assert.equal(manifest.id, base);
    assert.equal(manifest.name, assistantName);
    assert.equal(manifest.short_name, assistantName);
    const html = await (await get("/index.html")).text();
    const prefix = "assets/batty/" + color + "-" + artwork + "-";
    assert(html.includes("<title>Test &amp; " + costume + "</title>"));
    assert(html.includes('href="./' + prefix + 'apple.png"'));
    assert(html.includes('href="./' + prefix + '96.png"'));
    const apple = { src: base + prefix + "apple.png", sizes: "180x180" };
    for (const { src, sizes, purpose } of [...manifest.icons, apple]) {
      assert(src.startsWith(base + prefix));
      assert(!seen.has(src));
      seen.add(src);
      const icon = await get("/" + src.slice(base.length));
      assert.equal(icon.headers.get("content-type"), "image/png");
      const image = sharp(Buffer.from(await icon.arrayBuffer()));
      const { width, height } = await image.metadata();
      assert.equal(width + "x" + height, sizes);
      const corners = await image
        .extract({ left: 0, top: 0, width: 1, height: 1 })
        .ensureAlpha()
        .raw()
        .toBuffer();
      assert.equal(corners[3], purpose === "maskable" || src === apple.src ? 255 : 0);
    }
  }
}
