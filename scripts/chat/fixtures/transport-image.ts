import { deflateSync } from 'zlib';
/** Uncompressed RGBA makes a reproducible >1MiB PNG without downloading a test fixture. */
export function transportImage(side = 512, minBytes = 0): Buffer {
  const stride = side * 4 + 1, pixels = Buffer.alloc(stride * side, 255);
  for (let y = 0; y < side; y++) {
    pixels[y * stride] = 0;
    for (let x = 0; x < side; x++) if ((x - side / 2) ** 2 + (y - side / 2) ** 2 <= (side * 0.3125) ** 2) {
      const i = y * stride + 1 + x * 4; pixels[i] = 0; pixels[i + 1] = 92; pixels[i + 2] = 255;
    }
  }
  const crc = (data: Buffer) => {
    let value = 0xffffffff;
    for (const byte of data) { value ^= byte; for (let i = 0; i < 8; i++) value = value >>> 1 ^ (value & 1 ? 0xedb88320 : 0); }
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const name = Buffer.from(type), head = Buffer.alloc(4), tail = Buffer.alloc(4); head.writeUInt32BE(data.length); tail.writeUInt32BE(crc(Buffer.concat([name, data])));
    return Buffer.concat([head, name, data, tail]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(side, 0); header.writeUInt32BE(side, 4); header[8] = 8; header[9] = 6;
  const chunks = [Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels, { level: 0 })), chunk('IEND', Buffer.alloc(0))];
  const size = chunks.reduce((sum, value) => sum + value.length, 0);
  if (minBytes > size) {
    // A real ancillary PNG chunk reaches byte boundaries without altering the pixels.
    const padding = Buffer.alloc(Math.max(8, minBytes - size - 12), 0x61);
    padding.write('padding\0');
    chunks.splice(-1, 0, chunk('tEXt', padding));
  }
  return Buffer.concat(chunks);
}
