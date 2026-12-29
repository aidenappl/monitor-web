// Renders the home-screen icons in public/icons/ from the brand mark.
//
//   node scripts/make-icons.mjs
//
// A dev tool, not part of the build: the PNGs are committed. It uses sharp,
// which Next.js already installs (no new dependency). Re-run it when the logo
// changes.
//
// - icon-192 / icon-512 ("any"): Monitor-Logo-Dark.svg as drawn (rounded tile).
// - maskable-512: the orb on a full-bleed #030712 square. The orb and its ring
//   span 61% of the tile, inside the 80% safe zone every mask keeps.
// - apple-touch-icon (180): full-bleed too. iOS rounds the corners itself and
//   paints transparent pixels black, so a pre-rounded tile would show its corners.
import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const pub = path.join(root, "public");
const out = path.join(pub, "icons");
const BG = "#030712"; // the Dark logo's tile colour

const tile = await readFile(path.join(pub, "Monitor-Logo-Dark.svg"));
const mark = await readFile(path.join(pub, "Monitor-Logo-Transparent.svg"));

await mkdir(out, { recursive: true });

async function rounded(size, file) {
  await sharp(tile, { density: (72 * size) / 512 * 2 })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toFile(path.join(out, file));
}

async function fullBleed(size, file) {
  const orb = await sharp(mark, { density: (72 * size) / 512 * 2 }).resize(size, size).png().toBuffer();
  await sharp({ create: { width: size, height: size, channels: 4, background: BG } })
    .composite([{ input: orb }])
    .flatten({ background: BG })
    .png({ compressionLevel: 9 })
    .toFile(path.join(out, file));
}

await rounded(192, "icon-192.png");
await rounded(512, "icon-512.png");
await fullBleed(512, "maskable-512.png");
await fullBleed(180, "apple-touch-icon.png");
console.log("wrote public/icons/{icon-192,icon-512,maskable-512,apple-touch-icon}.png");
