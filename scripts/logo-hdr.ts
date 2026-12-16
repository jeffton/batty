import { deflateSync, crc32 } from "node:zlib";
import sharp from "sharp";
function chunk(type: string, data: Buffer) {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, crc]);
}

function linear(value: number) {
  const encoded = value / 255;
  return encoded <= 0.04045 ? encoded / 12.92 : ((encoded + 0.055) / 1.055) ** 2.4;
}

// ST 2084, absolute cd/m². SDR reference white is 203 nits; the logo's
// brightest white reaches 360 nits (1.77×). No hue or saturation boost.
function pq(value: number) {
  const p = ((value * 360) / 10000) ** (2610 / 16384);
  return ((3424 / 4096 + (2413 / 128) * p) / (1 + (2392 / 128) * p)) ** (2523 / 32);
}

export async function hdrLogo(source: Buffer) {
  const { data, info } = await sharp(source)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const rows = Buffer.alloc(info.height * (1 + info.width * 8));
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const source = (y * info.width + x) * 4;
      const target = y * (1 + info.width * 8) + 1 + x * 8;
      const r = linear(data[source]!);
      const g = linear(data[source + 1]!);
      const b = linear(data[source + 2]!);
      // Linear sRGB to linear BT.2020, D65 white point unchanged.
      const rgb = [
        0.627404 * r + 0.329283 * g + 0.043313 * b,
        0.069097 * r + 0.91954 * g + 0.011362 * b,
        0.016391 * r + 0.088013 * g + 0.895595 * b,
      ];
      rgb.forEach((value, channel) =>
        rows.writeUInt16BE(Math.round(pq(value) * 65535), target + channel * 2),
      );
      // PNG stores straight alpha: preserve coverage, never apply PQ to alpha.
      rows.writeUInt16BE(data[source + 3]! * 257, target + 6);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(info.width);
  header.writeUInt32BE(info.height, 4);
  header[8] = 16;
  header[9] = 6; // RGBA

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("cICP", Buffer.from([9, 16, 0, 1])), // BT.2020 / PQ / RGB / full range
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
