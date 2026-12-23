import { readFile } from "node:fs/promises";
import type { Plugin } from "vite";
import sharp, { type OutputInfo } from "sharp";
import {
  APP_COLOR_OPTIONS,
  COSTUMES,
  ICON_VARIANTS,
  iconPath,
  type AppColor,
  type Costume,
  type IconVariant,
  appColorOption,
} from "../src/shared/appearance";
import { hdrLogo } from "./logo-hdr";

type Logo = { color: AppColor; costume: Costume };
const assets = "src/client/assets/batty";
const logos = APP_COLOR_OPTIONS.flatMap(({ id: color }) =>
  COSTUMES.map(({ id: costume }) => ({ color, costume })),
);

function tint(edge: string, shifts: number[]) {
  return (
    "#" +
    shifts
      .map((shift, index) => {
        const start = index * 2 + 1;
        const value = Number.parseInt(edge.slice(start, start + 2), 16) + shift;
        return Math.max(0, Math.min(255, value)).toString(16).padStart(2, "0");
      })
      .join("")
  );
}

export async function composeLogo({ color, costume }: Logo) {
  const edge = appColorOption(color).edge;
  const overlay = costume === "none" ? "" : await readFile(`${assets}/${costume}.svg`, "utf8");
  const source = await readFile(`${assets}/base.svg`, "utf8");
  return source
    .replace("#7ed0c9", tint(edge, [34, 27, 19]))
    .replace("#6fc5c1", tint(edge, [19, 16, 11]))
    .replace("#5cb5b6", edge)
    .replace("#48a1a8", tint(edge, [-20, -20, -14]))
    .replace("#3b939c", tint(edge, [-33, -34, -26]))
    .replace('<g id="costume"/>', () => `<g id="costume">${overlay}</g>`);
}

function fullBleed(svg: string, variant: "apple" | "dock" | "maskable") {
  const filled = svg.replaceAll('<use xlink:href="#batty-tile"', '<rect width="748" height="748"');
  if (variant === "apple") return filled;
  const large = filled.replace('width="748" height="748"', 'width="1024" height="1024"');
  if (variant === "dock") return large;
  return large
    .replace('<g id="face"', '<g transform="translate(82.28 82.28) scale(.78)"><g id="face"')
    .replace(/<\/svg>\s*$/, "</g></svg>");
}

function sleeping(svg: string) {
  return svg
    .replace("url(#batty-cutouts)", "url(#batty-sleep)")
    .replace('id="eyes"', 'id="eyes" display="none"')
    .replace('id="rims"', 'id="rims" display="none"')
    .replace(
      '<g id="costume">',
      '<path d="M213 347q35 29 70 0M465 347q35 29 70 0" fill="none" stroke="url(#batty-edge)" stroke-width="13" stroke-linecap="round"/><g id="costume">',
    );
}

function raster(svg: string, size: number) {
  return sharp(Buffer.from(svg)).resize(size).png().toBuffer();
}

function createIconRenderer(logo: Logo) {
  const svg = composeLogo(logo);
  let transparent: Promise<{ data: Buffer; info: OutputInfo }> | undefined;
  const pending = new Map<IconVariant, Promise<Buffer>>();

  async function render(variant: IconVariant): Promise<Buffer> {
    if (variant === "hdr") return hdrLogo(await get("96"));

    const source = await svg;
    if (variant === "apple" || variant === "dock" || variant === "maskable")
      return raster(fullBleed(source, variant), variant === "apple" ? 180 : 1024);
    if (variant === "sleep")
      return sharp(Buffer.from(sleeping(source)))
        .resize(512)
        .webp({ quality: 95 })
        .toBuffer();

    const { data, info } = await (transparent ??= sharp(Buffer.from(source))
      .raw()
      .toBuffer({ resolveWithObject: true }));
    return sharp(data, { raw: info }).resize(Number(variant)).png().toBuffer();
  }

  function get(variant: IconVariant) {
    const cached = pending.get(variant);
    if (cached) return cached;
    const result = render(variant);
    pending.set(variant, result);
    return result;
  }

  return get;
}

export function battyIcons(): Plugin {
  return {
    name: "batty-icons",
    async generateBundle() {
      for (const logo of logos) {
        const render = createIconRenderer(logo);
        for (const variant of ICON_VARIANTS) {
          this.emitFile({
            type: "asset",
            fileName: iconPath(logo, variant),
            source: await render(variant),
          });
        }
      }
    },
    configureServer(server) {
      const renderers = new Map<Logo, ReturnType<typeof createIconRenderer>>();
      const paths = new Map(
        logos.flatMap((logo) =>
          ICON_VARIANTS.map(
            (variant) => ["/" + iconPath(logo, variant), { logo, variant }] as const,
          ),
        ),
      );
      server.middlewares.use(async (request, response, next) => {
        const icon = paths.get(request.url!);
        if (!icon) return next();
        try {
          let render = renderers.get(icon.logo);
          if (!render) {
            render = createIconRenderer(icon.logo);
            renderers.set(icon.logo, render);
          }
          const result = await render(icon.variant);
          response.setHeader("Content-Type", icon.variant === "sleep" ? "image/webp" : "image/png");
          response.end(result);
        } catch (error) {
          renderers.delete(icon.logo);
          next(error);
        }
      });
    },
  };
}
