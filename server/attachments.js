// Messages typed in the dashboard: limits, and the images that go with them. Agents' inboxes only
// take text, so an image is saved to a private temp folder on the machine the session runs on and
// the message names the file. Nothing is written to an agent's own folders.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const MAX_MESSAGE = 20000;
export const MAX_IMAGES = 4;
export const MAX_IMAGES_BYTES = 8 * 1024 * 1024;                  // all images of one message together
export const MAX_MESSAGE_BODY = Math.ceil(MAX_IMAGES_BYTES * 4 / 3) + MAX_MESSAGE * 6 + 8192; // as JSON
const KEEP_MS = 24 * 3600e3;
const KEEP_BYTES = 200 * 1024 * 1024; // so a misbehaving hub can't fill the disk; the oldest go first
const PREFIX = 'agent-hub-images-';

// The type comes from the bytes; a name or type the sender gives is never used.
export function imageType(buf) {
  if (buf.length < 12) return null;
  if (buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (/^GIF8[79]a/.test(buf.toString('latin1', 0, 6))) return 'gif';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

const bad = (message) => Object.assign(new Error(message), { status: 400 });

// Checks one message from a browser or a hub: { text, images: [base64] } -> the same, or throws.
export function cleanMessage(m) {
  const text = typeof m?.text === 'string' ? m.text.replaceAll('\u0000', '').trim() : '';
  const images = m?.images == null ? [] : m.images;
  if (!Array.isArray(images) || images.length > MAX_IMAGES) throw bad(`Up to ${MAX_IMAGES} images per message`);
  if (!text && !images.length) throw bad('Empty message');
  if (text.length > MAX_MESSAGE) throw bad(`Messages are limited to ${MAX_MESSAGE} characters`);
  let total = 0;
  for (const b64 of images) {
    if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw bad('Unreadable image');
    const buf = Buffer.from(b64, 'base64');
    total += buf.length;
    if (total > MAX_IMAGES_BYTES) throw bad(`Images are limited to ${MAX_IMAGES_BYTES / 1048576} MB per message`);
    if (!imageType(buf)) throw bad('Only PNG, JPEG, GIF and WebP images can be sent');
  }
  return { text, images };
}

export function makeRoom(d, extra, limit = KEEP_BYTES) {
  const files = fs.readdirSync(d).map((n) => ({ p: path.join(d, n), st: fs.statSync(path.join(d, n)) })).sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
  let total = files.reduce((n, f) => n + f.st.size, extra);
  for (const f of files) {
    if (total <= limit) break;
    fs.rmSync(f.p, { force: true });
    total -= f.st.size;
  }
}

let dir = null;
// Saves a message's images for this machine's user only and returns their paths.
export function saveImages(images, base = os.tmpdir()) {
  if (!images.length) return [];
  try {
    if (!dir || !fs.existsSync(dir)) dir = fs.mkdtempSync(path.join(base, PREFIX)); // 0700
    makeRoom(dir, images.reduce((n, b64) => n + b64.length, 0));
    return images.map((b64) => {
      const buf = Buffer.from(b64, 'base64');
      const file = path.join(dir, `${randomUUID()}.${imageType(buf)}`);
      fs.writeFileSync(file, buf, { mode: 0o600, flag: 'wx' });
      return file;
    });
  } catch (e) {
    throw new Error(`Could not save the image (${e.code || 'error'}).`); // fs messages name paths
  }
}

// Removes images older than a day, including those a previous run left behind.
export function sweepImages(base = os.tmpdir(), now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(base).filter((n) => n.startsWith(PREFIX)); } catch { /* nothing to clean */ }
  for (const n of names) {
    const d = path.join(base, n);
    try {
      if (!fs.lstatSync(d).isDirectory()) continue;
      for (const f of fs.readdirSync(d)) {
        const p = path.join(d, f);
        if (now - fs.lstatSync(p).mtimeMs > KEEP_MS) fs.rmSync(p, { force: true });
      }
      if (d !== dir && !fs.readdirSync(d).length) fs.rmdirSync(d);
    } catch { /* another user's, or in use */ }
  }
}

// The text an agent gets: what the user typed, then where the images are.
export function withImages(text, files) {
  if (!files.length) return text;
  const list = files.map((f) => `- ${f}`).join('\n');
  return `${text ? `${text}\n\n` : ''}Attached image${files.length > 1 ? 's' : ''} (open with your file reading tool):\n${list}`;
}
