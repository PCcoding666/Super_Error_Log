import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { hash, validBox } from './common.mjs';

// Keep external inputs next to the explicit manifest. Don't follow links or read
// devices, sockets or named pipes. The runner never searches for a user's photos.
function localFile(folder, file) {
  if (typeof file !== 'string' || file.length > 255 || /[/\\:\0]/.test(file) || file.startsWith('.'))
    throw Error('invalid image file');
  const filePath = path.join(folder, file);
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw Error('invalid source');
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw Error('invalid source');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function preview(bytes, masks) {
  // Reject vector formats before handing anything to an image decoder.
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = bytes.toString('hex', 0, 8) === '89504e470d0a1a0a';
  const webp = bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
  if (!jpeg && !png && !webp) throw Error('invalid image signature');
  const image = sharp(bytes, { limitInputPixels: 40_000_000, failOn: 'warning' });
  const meta = await image.metadata();
  if (!['jpeg', 'png', 'webp'].includes(meta.format) || (meta.pages ?? 1) !== 1) throw Error('invalid format');
  // Burn in reviewed masks before resizing. Decode pixels and create a fresh
  // image so no embedded thumbnail, metadata or alpha layer survives.
  const { data, info } = await image
    .rotate()
    .toColourspace('srgb')
    .flatten({ background: '#fff' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  for (const [x0, y0, x1, y1] of masks) {
    const start = Math.floor((x0 * width) / 1000),
      end = Math.ceil((x1 * width) / 1000);
    for (let y = Math.floor((y0 * height) / 1000); y < Math.ceil((y1 * height) / 1000); y++) {
      data.fill(32, (y * width + start) * channels, (y * width + end) * channels);
    }
  }
  const result = await sharp(data, { raw: { width, height, channels } })
    .resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 88 })
    .toBuffer({ resolveWithObject: true });
  return {
    mime: 'image/webp',
    width: result.info.width,
    height: result.info.height,
    sha256: hash(result.data),
    data: result.data.toString('base64'),
  };
}

export async function loadPhotos(doc, { folder, images }) {
  const output = {};
  // Decode serially to bound the peak memory of high-resolution pages.
  for (const { id, image } of doc.pages) {
    if (!image) {
      output[id] = { error: 'missing' };
      continue;
    }
    if (
      image.reviewed !== true ||
      !Array.isArray(image.masks) ||
      image.masks.length > 128 ||
      !image.masks.every(validBox)
    ) {
      output[id] = { error: 'unmasked' };
      continue;
    }
    const identity = (doc.exclusions ?? []).filter((e) => e.page === id && e.kind === 'identity').map((e) => e.box);
    try {
      const bytes = images ? images.get(image.file) : localFile(folder, image.file);
      if (!bytes) {
        output[id] = { error: 'missing' };
        continue;
      }
      if (hash(bytes) !== image.sha256) {
        output[id] = { error: 'mismatch' };
        continue;
      }
      output[id] = await preview(bytes, [...image.masks, ...identity]);
    } catch (error) {
      output[id] = { error: error.code === 'ENOENT' ? 'missing' : 'unreadable' };
    }
  }
  return output;
}
