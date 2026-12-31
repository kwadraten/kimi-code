#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KIT = path.join(ROOT, 'scripts', 'icon-tools', 'brand');

const ICON_CORNER_RATIO = 0.26;
const CONTINUOUS_CORNER = [1.52866483, 1.08849323, 0.86840689, 0.07491176, 0.63149399, 0.37282392, 0.16906013];
const ICO_HEADER = 6;
const ICO_ENTRY = 16;

let sharp;
try {
  sharp = (await import('sharp')).default;
} catch {
  console.error('sharp is required — run `pnpm -C scripts/icon-tools install` first.');
  process.exit(1);
}

const written = [];
function save(file, buf) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  written.push(path.relative(ROOT, file));
}

function continuousSquarePath(size, radius) {
  const [a, b, c, d, e, f, g] = CONTINUOUS_CORNER;
  const r = Math.min(radius, size / 2 / a);
  const corners = [
    [size, 0, 1, 0, 0, 1],
    [size, size, 0, 1, -1, 0],
    [0, size, -1, 0, 0, -1],
    [0, 0, 0, -1, 1, 0],
  ];
  const segments = [
    [[b, 0], [c, 0], [e, d]],
    [[f, g], [g, f], [d, e]],
    [[0, c], [0, b], [0, a]],
  ];
  const parts = [];
  for (const [cx, cy, ix, iy, ox, oy] of corners) {
    const pt = ([u, v]) => `${(cx - u * r * ix + v * r * ox).toFixed(3)} ${(cy - u * r * iy + v * r * oy).toFixed(3)}`;
    parts.push(`${parts.length === 0 ? 'M' : 'L'} ${pt([a, 0])}`);
    for (const seg of segments) parts.push(`C ${seg.map(pt).join(' ')}`);
  }
  return `${parts.join(' ')} Z`;
}

async function applyMask(pngBuf, size) {
  const d = continuousSquarePath(size, size * ICON_CORNER_RATIO);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><path d="${d}" fill="#fff"/></svg>`;
  const maskPng = await sharp(Buffer.from(svg)).png().toBuffer();
  return sharp(pngBuf).ensureAlpha().composite([{ input: maskPng, blend: 'dest-in' }]).png().toBuffer();
}

function icoBuffer(framePngs, sizes) {
  const offsetBase = ICO_HEADER + ICO_ENTRY * sizes.length;
  const header = Buffer.alloc(ICO_HEADER);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  const entries = Buffer.alloc(ICO_ENTRY * sizes.length);
  let offset = offsetBase;
  sizes.forEach((s, i) => {
    const at = i * ICO_ENTRY;
    entries.writeUInt8(s >= 256 ? 0 : s, at);
    entries.writeUInt8(s >= 256 ? 0 : s, at + 1);
    entries.writeUInt8(0, at + 2);
    entries.writeUInt8(0, at + 3);
    entries.writeUInt16LE(1, at + 4);
    entries.writeUInt16LE(32, at + 6);
    entries.writeUInt32LE(framePngs[i].length, at + 8);
    entries.writeUInt32LE(offset, at + 12);
    offset += framePngs[i].length;
  });
  return Buffer.concat([header, entries, ...framePngs]);
}

async function rasterizeTile(svgPath, bgColor, size) {
  const meta = await sharp(svgPath).metadata();
  return sharp(svgPath, { density: 72 * (size / meta.width) })
    .flatten({ background: bgColor })
    .resize(size, size, { kernel: 'lanczos3' })
    .png()
    .toBuffer();
}

async function buildFavicon() {
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const full = await applyMask(await rasterizeTile(path.join(KIT, 'White Background.svg'), '#ffffff', 2712), 2712);
  const resize = (s) => sharp(full).resize(s, s, { kernel: 'lanczos3' }).png().toBuffer();
  save(path.join(ROOT, 'apps', 'desktop', 'src', 'renderer', 'public', 'favicon.ico'), icoBuffer(await Promise.all(sizes.map(resize)), sizes));
}

const fmt = (x) => {
  const s = x.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' || s === '' ? '0' : s;
};

function scalePath(d, s) {
  const tokens = d.match(/[MLCHZmlchz]|-?[\d.]+(?:e-?\d+)?/gi) ?? [];
  const out = [];
  let cmd = null;
  for (const t of tokens) {
    if (/^[MLCHZ]$/i.test(t)) {
      cmd = t.toUpperCase();
      out.push(t);
    } else if (/^[-\d.]/.test(t)) {
      if (cmd === null || cmd === 'Z') throw new Error(`malformed path: ${d.slice(0, 40)}…`);
      out.push(fmt(parseFloat(t) * s));
    } else {
      throw new Error(`unsupported path command in: ${d.slice(0, 40)}…`);
    }
  }
  return out.join(' ');
}

function parseKitSvg(file) {
  const src = fs.readFileSync(file, 'utf8');
  const paths = [...src.matchAll(/<path\s+([^>]*?)\s*\/?>/g)].map((m) =>
    Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]])),
  );
  if (paths.length !== 7) throw new Error(`${path.basename(file)}: expected 7 paths, got ${paths.length}`);
  const rects = [...src.matchAll(/<rect\s+([^>]*?)\s*\/?>/g)].map((m) =>
    Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]])),
  );
  const term = rects.find((r) => r.fill === '#002E58');
  if (!term) throw new Error(`${path.basename(file)}: terminal bar rect not found`);
  const grad = src.match(/gradientTransform="translate\(([\d.]+) ([\d.]+)\) scale\(([\d.]+)\)"/);
  if (!grad) throw new Error(`${path.basename(file)}: face gradientTransform not found`);
  const vb = src.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/);
  if (!vb) throw new Error(`${path.basename(file)}: viewBox not found`);
  return { paths, term, grad, vbW: parseFloat(vb[1]), vbH: parseFloat(vb[2]) };
}

function markInner(kit, s, { gradIdAttr, gradFillAttr, chevronStroke, indent, canary = false }) {
  const sp = kit.paths.map((p) => scalePath(p.d, s));
  const [gx, gy, gr] = [1, 2, 3].map((i) => fmt(parseFloat(kit.grad[i]) * s));
  const t = {
    x: fmt(parseFloat(kit.term.x ?? '0') * s),
    y: fmt(parseFloat(kit.term.y ?? '0') * s),
    w: fmt(parseFloat(kit.term.width) * s),
    h: fmt(parseFloat(kit.term.height) * s),
    rx: fmt(parseFloat(kit.term.rx) * s),
  };
  for (const i of [4, 5]) {
    if (!kit.paths[i]['stroke-width']) throw new Error(`kit path ${i}: stroke-width not found`);
  }
  const swChevron = fmt(parseFloat(kit.paths[4]['stroke-width']) * s);
  const swDash = fmt(parseFloat(kit.paths[5]['stroke-width']) * s);
  const canaryColors = Object.fromEntries(CANARY_RECOLORS);
  const paint = (attribute, stable) =>
    canary ? `:${attribute}="canary ? '${canaryColors[stable]}' : '${stable}'"` : `${attribute}="${stable}"`;
  const i1 = indent;
  const i2 = indent + '  ';
  const i3 = indent + '    ';
  return [
    `${i1}<defs>`,
    `${i2}<radialGradient ${gradIdAttr} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(${gx} ${gy}) scale(${gr})">`,
    `${i3}<stop ${paint('stop-color', '#117DFB')} />`,
    `${i3}<stop offset="0.759254" ${paint('stop-color', '#449BFF')} />`,
    `${i3}<stop offset="1" ${paint('stop-color', '#77B6FF')} />`,
    `${i2}</radialGradient>`,
    `${i1}</defs>`,
    `${i1}<path d="${sp[0]}" ${paint('fill', '#2389FF')} />`,
    `${i1}<path d="${sp[1]}" ${gradFillAttr} />`,
    `${i1}<g class="ch-eyes" fill="#fff">`,
    `${i2}<path class="ch-eye" d="${sp[2]}" />`,
    `${i2}<path class="ch-eye" d="${sp[3]}" />`,
    `${i1}</g>`,
    `${i1}<rect x="${t.x}" y="${t.y}" width="${t.w}" height="${t.h}" rx="${t.rx}" fill="#002E58" />`,
    `${i1}<path d="${sp[4]}" stroke="${chevronStroke}" stroke-width="${swChevron}" stroke-linecap="round" />`,
    `${i1}<path d="${sp[5]}" ${paint('stroke', '#007CFF')} stroke-width="${swDash}" stroke-linecap="round" />`,
    `${i1}<path d="${sp[6]}" ${paint('fill', '#1783FF')} />`,
  ];
}

function genBrandLogo(kit) {
  const W = 120;
  const s = W / kit.vbW;
  const rx = fmt(0.225 * W);
  const inner = markInner(kit, s, {
    gradIdAttr: ':id="faceId"',
    gradFillAttr: ':fill="`url(#${faceId})`"',
    chevronStroke: 'white',
    indent: '    ',
    canary: true,
  });
  return [
    '  <svg',
    '    ref="logoRef"',
    '    :class="[\'brand-logo\', `bl-variant-${variant}`]"',
    '    :style="{ width: `${size}px`, height: `${size}px` }"',
    `    viewBox="0 0 ${W} ${W}"`,
    '    fill="none"',
    '    xmlns="http://www.w3.org/2000/svg"',
    '    role="img"',
    '    aria-label="Kimi Code"',
    '    @click="blinkOnce"',
    '  >',
    `    <rect class="bl-tile bl-tile-light" width="${W}" height="${W}" rx="${rx}" fill="black" />`,
    `    <rect class="bl-tile bl-tile-dark" width="${W}" height="${W}" rx="${rx}" fill="white" />`,
    ...inner,
    '  </svg>',
  ].join('\n');
}

function genSidebarLogo(kit) {
  const W = 32;
  const s = W / kit.vbW;
  const H = fmt(kit.vbH * s);
  const inner = markInner(kit, s, {
    gradIdAttr: 'id="chLogoFace"',
    gradFillAttr: 'fill="url(#chLogoFace)"',
    chevronStroke: '#fff',
    indent: '              ',
  });
  return [
    `            <svg ref="logoRef" class="ch-logo" viewBox="0 0 ${W} ${H}" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Kimi Code" @click="onLogoClick">`,
    ...inner,
    '            </svg>',
  ].join('\n');
}

function spliceBrandMark(file, block, srcName) {
  const src = fs.readFileSync(file, 'utf8');
  const m = src.match(/^([ \t]*)<!-- brand-mark:start/m);
  if (!m) throw new Error(`${path.relative(ROOT, file)}: brand-mark:start marker not found`);
  const indent = m[1];
  const start =
    `${indent}<!-- brand-mark:start — generated by scripts/icon-tools/build-brand-icons.mjs from\n` +
    `${indent}     scripts/icon-tools/brand/${srcName}; do not edit by hand -->`;
  const re = /[ \t]*<!-- brand-mark:start[\s\S]*?<!-- brand-mark:end -->/;
  if (!re.test(src)) throw new Error(`${path.relative(ROOT, file)}: brand-mark region not found`);
  save(file, src.replace(re, `${start}\n${block}\n${indent}<!-- brand-mark:end -->`));
}

function buildComponentMarks() {
  const whiteKit = parseKitSvg(path.join(KIT, 'White Background.svg'));
  const originalKit = parseKitSvg(path.join(KIT, 'Original Logo.svg'));
  const brandLogo = genBrandLogo(whiteKit);
  const sidebarLogo = genSidebarLogo(originalKit);
  const app = path.join(ROOT, 'apps', 'desktop', 'src', 'renderer');
  spliceBrandMark(path.join(app, 'components/onboarding/BrandLogo.vue'), brandLogo, 'White Background.svg');
  spliceBrandMark(path.join(app, 'components/Sidebar.vue'), sidebarLogo, 'Original Logo.svg');
}

await buildFavicon();
buildComponentMarks();
console.log('Regenerated brand resources:');
for (const f of written) console.log('  ✓', f);
