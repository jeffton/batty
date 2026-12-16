import assert from "node:assert/strict";
import sharp from "sharp";

const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";
const android =
  "Mozilla/5.0 (Linux; Android 13; K) AppleWebKit/537.36 Chrome/160.0.0.0 Mobile Safari/537.36";

async function faceWidth(image) {
  const row = await image
    .clone()
    .resize(512)
    .extract({ left: 0, top: 256, width: 512, height: 1 })
    .removeAlpha()
    .raw()
    .toBuffer();
  const porcelain = (x) => row[x * 3] > 200 && row[x * 3 + 1] > 200 && row[x * 3 + 2] > 180;
  const pixels = Array.from({ length: 512 }, (_, x) => x).filter(porcelain);
  return pixels.at(-1) - pixels[0] + 1;
}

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
    const response = await get("/manifest.webmanifest", { headers: { "user-agent": android } });
    assert.match(response.headers.get("vary"), /user-agent/i);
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
    const macResponse = await get("/manifest.webmanifest", { headers: { "user-agent": mac } });
    const macManifest = await macResponse.json();
    const dock = {
      src: base + prefix + "dock.png",
      type: "image/png",
      sizes: "1024x1024",
      purpose: "maskable",
    };
    const maskable = manifest.icons.find((icon) => icon.purpose === "maskable");
    assert.equal(maskable.src, base + prefix + "maskable.png");
    assert.deepEqual(macManifest, {
      ...manifest,
      icons: manifest.icons.map((icon) => (icon === maskable ? dock : icon)),
    });

    for (const { src, sizes, purpose } of [...manifest.icons, apple, dock]) {
      assert(src.startsWith(base + prefix));
      assert(!seen.has(src));
      seen.add(src);
      const icon = await get("/" + src.slice(base.length));
      assert.equal(icon.headers.get("content-type"), "image/png");
      const image = sharp(Buffer.from(await icon.arrayBuffer()));
      const { width, height } = await image.metadata();
      assert.equal(width + "x" + height, sizes);
      if ((costume === "none" || costume === "roy") && src === dock.src) {
        const widthAt512 = await faceWidth(image);
        assert(
          Math.abs(widthAt512 - 350) <= 2,
          `${src} face width ${widthAt512}, original 350/512`,
        );
      }
      const corners = await image
        .extract({ left: 0, top: 0, width: 1, height: 1 })
        .ensureAlpha()
        .raw()
        .toBuffer();
      assert.equal(corners[3], purpose === "maskable" || src === apple.src ? 255 : 0);
    }
  }
}
