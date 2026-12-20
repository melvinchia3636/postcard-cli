import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

export interface ScanOptions {
  dir: string;
  dpi?: number;
  mode?: "color" | "gray" | "lineart";
  /** Counter-clockwise pre-rotation in degrees (default 90). 0 = none. */
  rotationCCW?: number;
  /** Set SCAN_PROCESS=0 to skip isolation/straightening/cropping. */
  process?: boolean;
  deviceUri?: string;
}

const DEFAULT_DEVICE_URI = "hpaio:/usb/DeskJet_2300_series?serial=CN27M422Y5";

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function scannerOutputTail(stdout: string, stderr: string): string {
  return `${stdout}\n${stderr}`
    .split(/\r|\n/)
    .map((l) => stripAnsi(l).trimEnd())
    .filter((l) => l.trim() && !l.includes("Reading data"))
    .slice(-20)
    .join("\n");
}

async function run(cmd: string[], env?: Record<string, string | undefined>): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    env: env ?? process.env,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function nextNumberedOutput(dir: string): { next: number; out: string } {
  let last = 0;
  for (const name of fs.readdirSync(dir)) {
    const m = /^(\d+)\.png$/.exec(name);
    if (m) last = Math.max(last, Number.parseInt(m[1], 10));
  }
  const next = last + 1;
  return { next, out: path.join(dir, `${next}.png`) };
}

/* ------------------------- image processing helpers ------------------------- */

function rgbLum(r: number, g: number, b: number): number {
  return (r * 299 + g * 587 + b * 114) >> 10;
}

function downsampleBinary(
  bin: Uint8Array,
  W: number,
  H: number,
  tw: number,
  th: number,
  lxMap: Int32Array,
  lyMap: Int32Array,
): Uint8Array {
  const area = new Uint16Array(tw * th);
  const cnt = new Uint16Array(tw * th);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    const lrow = lyMap[y] * tw;
    for (let x = 0; x < W; x++) {
      const idx = lrow + lxMap[x];
      area[idx]++;
      if (bin[row + x]) cnt[idx]++;
    }
  }
  const out = new Uint8Array(tw * th);
  for (let i = 0; i < out.length; i++) {
    if (area[i] && cnt[i] * 2 >= area[i]) out[i] = 1;
  }
  return out;
}

function largestComponent(bin: Uint8Array, w: number, h: number): { labels: Int32Array; bestLabel: number } {
  const labels = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  let label = 0;
  let bestLabel = 0;
  let bestSize = 0;
  for (let start = 0; start < w * h; start++) {
    if (!bin[start] || labels[start]) continue;
    label++;
    let sp = 0;
    labels[start] = label;
    stack[sp++] = start;
    let size = 0;
    while (sp > 0) {
      const i = stack[--sp];
      size++;
      const x = i % w;
      const y = (i - x) / w;
      if (x > 0) {
        const j = i - 1;
        if (bin[j] && !labels[j]) {
          labels[j] = label;
          stack[sp++] = j;
        }
      }
      if (x < w - 1) {
        const j = i + 1;
        if (bin[j] && !labels[j]) {
          labels[j] = label;
          stack[sp++] = j;
        }
      }
      if (y > 0) {
        const j = i - w;
        if (bin[j] && !labels[j]) {
          labels[j] = label;
          stack[sp++] = j;
        }
      }
      if (y < h - 1) {
        const j = i + w;
        if (bin[j] && !labels[j]) {
          labels[j] = label;
          stack[sp++] = j;
        }
      }
    }
    if (size > bestSize) {
      bestSize = size;
      bestLabel = label;
    }
  }
  return { labels, bestLabel };
}

/** Binary erosion with a square window of side 2r+1 (out-of-bounds = 0). */
function erodeBinary(bin: Uint8Array, W: number, H: number, r: number): Uint8Array {
  const need = 2 * r + 1;
  const tmp = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    let win = 0;
    for (let x = 0; x <= Math.min(r, W - 1); x++) win += bin[row + x];
    for (let x = 0; x < W; x++) {
      if (win === need) tmp[row + x] = 1;
      const add = x + 1 + r;
      if (add < W) win += bin[row + add];
      const rem = x - r;
      if (rem >= 0) win -= bin[row + rem];
    }
  }
  const out = new Uint8Array(W * H);
  for (let x = 0; x < W; x++) {
    let win = 0;
    for (let y = 0; y <= Math.min(r, H - 1); y++) win += tmp[y * W + x];
    for (let y = 0; y < H; y++) {
      if (win === need) out[y * W + x] = 1;
      const add = y + 1 + r;
      if (add < H) win += tmp[add * W + x];
      const rem = y - r;
      if (rem >= 0) win -= tmp[rem * W + x];
    }
  }
  return out;
}

type Point = [number, number];

function cross(o: Point, a: Point, b: Point): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function convexHull(points: Point[]): Point[] {
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const lower: Point[] = [];
  for (const p of points) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Point[] = [];
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * In-place: isolate the postcard against the scanner background, straighten
 * its slight tilt, crop tightly to the card, and write the processed PNG.
 */
export async function processScannedImage(file: string, dpi = 300): Promise<void> {
  const { data, info } = await sharp(file)
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });

  const W = info.width;
  const H = info.height;
  if (info.channels !== 3) {
    throw new Error(`Unexpected scan format: ${info.channels} channel(s)`);
  }
  const N = W * H;
  const rgb = data;

  // 1. Estimate the background colour: modal luminance bin among border pixels.
  const band = 6;
  const borderIdx: number[] = [];
  for (let x = 0; x < W; x += 3) {
    for (let y = 0; y < band; y += 2) borderIdx.push(y * W + x);
    for (let y = Math.max(0, H - band); y < H; y += 2) borderIdx.push(y * W + x);
  }
  for (let y = 0; y < H; y += 3) {
    for (let x = 0; x < band; x += 2) borderIdx.push(y * W + x);
    for (let x = Math.max(0, W - band); x < W; x += 2) borderIdx.push(y * W + x);
  }
  const bins = new Int32Array(16);
  for (const i of borderIdx) {
    const p = i * 3;
    const lum = rgbLum(rgb[p], rgb[p + 1], rgb[p + 2]);
    bins[Math.floor(lum / 16)]++;
  }
  let mode = 0;
  for (let b = 1; b < 16; b++) if (bins[b] > bins[mode]) mode = b;
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (const i of borderIdx) {
    const p = i * 3;
    const lum = rgbLum(rgb[p], rgb[p + 1], rgb[p + 2]);
    if (Math.floor(lum / 16) === mode) {
      rs.push(rgb[p]);
      gs.push(rgb[p + 1]);
      bs.push(rgb[p + 2]);
    }
  }
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const mid = rs.length >> 1;
  const bgR = rs[mid];
  const bgG = gs[mid];
  const bgB = bs[mid];

  // 2. Background-like pixels (within tolerance 32): 2 = candidate, 0 = object.
  const mask = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const p = i * 3;
    const dr = Math.abs(rgb[p] - bgR);
    const dg = Math.abs(rgb[p + 1] - bgG);
    const db = Math.abs(rgb[p + 2] - bgB);
    if (Math.max(dr, dg, db) <= 32) mask[i] = 2;
  }

  // 3. Flood-fill the background from the image border (mark reached as 1).
  const stack = new Int32Array(N);
  let sp = 0;
  const push = (i: number) => {
    mask[i] = 1;
    stack[sp++] = i;
  };
  for (let x = 0; x < W; x++) {
    if (mask[x] === 2) push(x);
    const bi = (H - 1) * W + x;
    if (mask[bi] === 2) push(bi);
  }
  for (let y = 0; y < H; y++) {
    const li = y * W;
    if (mask[li] === 2) push(li);
    const ri = li + W - 1;
    if (mask[ri] === 2) push(ri);
  }
  while (sp > 0) {
    const i = stack[--sp];
    const x = i % W;
    const y = (i - x) / W;
    if (x > 0 && mask[i - 1] === 2) push(i - 1);
    if (x < W - 1 && mask[i + 1] === 2) push(i + 1);
    if (y > 0 && mask[i - W] === 2) push(i - W);
    if (y < H - 1 && mask[i + W] === 2) push(i + W);
  }
  // Foreground = anything not reached by the background flood fill
  // (including dark pockets enclosed inside the postcard, value 2).
  for (let i = 0; i < N; i++) mask[i] = mask[i] === 1 ? 0 : 1;

  // 4. Keep only the largest connected foreground object (the postcard),
  //    labelling at 800 px wide for speed.
  const tw = 800;
  const th = Math.max(1, Math.round((H * tw) / W));
  const lx800 = new Int32Array(W);
  for (let x = 0; x < W; x++) lx800[x] = Math.min(tw - 1, Math.floor((x * tw) / W));
  const ly800 = new Int32Array(H);
  for (let y = 0; y < H; y++) ly800[y] = Math.min(th - 1, Math.floor((y * th) / H));
  const small = downsampleBinary(mask, W, H, tw, th, lx800, ly800);
  const { labels, bestLabel } = largestComponent(small, tw, th);
  if (!bestLabel) return; // nothing found: keep the scan as is

  // Full-res paper mask = foreground pixels belonging to the largest object.
  const paper = new Uint8Array(N);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    const lrow = ly800[y] * tw;
    for (let x = 0; x < W; x++) {
      if (mask[row + x] && labels[lrow + lx800[x]] === bestLabel) paper[row + x] = 1;
    }
  }

  // Shrink inward so the anti-aliased paper/glass edge never remains.
  const shrunk = erodeBinary(paper, W, H, 7);

  // Colour of the card's outer edge (median of the ring just inside the
  // eroded mask). Pixels outside the rounded corners are filled with this
  // instead of white, so dark cards don't get white corner remnants.
  const ringR: number[] = [];
  const ringG: number[] = [];
  const ringB: number[] = [];
  for (let y = 1; y < H - 1; y++) {
    const row = y * W;
    for (let x = 1; x < W - 1; x++) {
      const i = row + x;
      if (!shrunk[i]) continue;
      if (
        !shrunk[i - 1] ||
        !shrunk[i + 1] ||
        !shrunk[i - W] ||
        !shrunk[i + W]
      ) {
        const p = i * 3;
        ringR.push(rgb[p]);
        ringG.push(rgb[p + 1]);
        ringB.push(rgb[p + 2]);
      }
    }
  }
  ringR.sort((a, b) => a - b);
  ringG.sort((a, b) => a - b);
  ringB.sort((a, b) => a - b);
  const rm = ringR.length >> 1;
  const fillR = ringR.length ? ringR[rm] : 255;
  const fillG = ringG.length ? ringG[rm] : 255;
  const fillB = ringB.length ? ringB[rm] : 255;

  // 5. Measure tilt: minimum-area rectangle around the convex hull at 1100 px.
  const aw = 1100;
  const ah = Math.max(1, Math.round((H * aw) / W));
  const lx1100 = new Int32Array(W);
  for (let x = 0; x < W; x++) lx1100[x] = Math.min(aw - 1, Math.floor((x * aw) / W));
  const ly1100 = new Int32Array(H);
  for (let y = 0; y < H; y++) ly1100[y] = Math.min(ah - 1, Math.floor((y * ah) / H));
  const am = downsampleBinary(shrunk, W, H, aw, ah, lx1100, ly1100);
  const pts: Point[] = [];
  for (let i = 0; i < am.length; i++) {
    if (am[i]) pts.push([i % aw, Math.floor(i / aw)]);
  }
  if (pts.length < 3) return;
  const hull = convexHull(pts);

  let bestArea = Infinity;
  let deg = 0;
  let bestW = 0;
  let bestH = 0;
  for (let i = 0; i < hull.length; i++) {
    const [x1, y1] = hull[i];
    const [x2, y2] = hull[(i + 1) % hull.length];
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const ca = Math.cos(-ang);
    const sa = Math.sin(-ang);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [px, py] of hull) {
      const rx = px * ca - py * sa;
      const ry = px * sa + py * ca;
      if (rx < minX) minX = rx;
      if (rx > maxX) maxX = rx;
      if (ry < minY) minY = ry;
      if (ry > maxY) maxY = ry;
    }
    const rw = maxX - minX;
    const rh = maxY - minY;
    const area = rw * rh;
    if (area < bestArea) {
      bestArea = area;
      deg = (ang * 180) / Math.PI;
      bestW = rw;
      bestH = rh;
    }
  }
  if (bestW < bestH) deg += deg <= 0 ? 90 : -90;
  while (deg > 45) deg -= 90;
  while (deg < -45) deg += 90;

  // 6. Straighten (counter-clockwise by deg, like PIL rotate) and crop tightly.
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const nW = Math.ceil(Math.abs(W * cos) + Math.abs(H * sin));
  const nH = Math.ceil(Math.abs(W * sin) + Math.abs(H * cos));
  const rotMask = new Uint8Array(nW * nH);
  let bx0 = nW;
  let by0 = nH;
  let bx1 = -1;
  let by1 = -1;
  const cxOut = nW / 2;
  const cyOut = nH / 2;
  const cxSrc = W / 2;
  const cySrc = H / 2;
  for (let yo = 0; yo < nH; yo++) {
    const dy = yo + 0.5 - cyOut;
    for (let xo = 0; xo < nW; xo++) {
      const dx = xo + 0.5 - cxOut;
      // Inverse of the visual CCW rotation.
      const sx = cos * dx - sin * dy + cxSrc - 0.5;
      const sy = sin * dx + cos * dy + cySrc - 0.5;
      const ix = Math.round(sx);
      const iy = Math.round(sy);
      if (ix < 0 || ix >= W || iy < 0 || iy >= H) continue;
      if (shrunk[iy * W + ix]) {
        rotMask[yo * nW + xo] = 1;
        if (xo < bx0) bx0 = xo;
        if (xo > bx1) bx1 = xo;
        if (yo < by0) by0 = yo;
        if (yo > by1) by1 = yo;
      }
    }
  }
  if (bx1 < bx0 || by1 < by0) return;
  const cw = bx1 - bx0 + 1;
  const ch = by1 - by0 + 1;
  const outRgb = Buffer.alloc(cw * ch * 3);
  for (let i = 0; i < cw * ch; i++) {
    outRgb[i * 3] = fillR;
    outRgb[i * 3 + 1] = fillG;
    outRgb[i * 3 + 2] = fillB;
  }

  for (let yo = by0; yo <= by1; yo++) {
    const dy = yo + 0.5 - cyOut;
    const outRow = (yo - by0) * cw;
    for (let xo = bx0; xo <= bx1; xo++) {
      if (!rotMask[yo * nW + xo]) continue; // stays edge colour
      const dx = xo + 0.5 - cxOut;
      const sx = cos * dx - sin * dy + cxSrc - 0.5;
      const sy = sin * dx + cos * dy + cySrc - 0.5;
      let x0 = Math.floor(sx);
      let y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      if (x0 < 0) x0 = 0;
      if (y0 < 0) y0 = 0;
      if (x0 > W - 2) x0 = Math.max(0, W - 2);
      if (y0 > H - 2) y0 = Math.max(0, H - 2);
      const x1 = Math.min(W - 1, x0 + 1);
      const y1 = Math.min(H - 1, y0 + 1);
      const p00 = (y0 * W + x0) * 3;
      const p10 = (y0 * W + x1) * 3;
      const p01 = (y1 * W + x0) * 3;
      const p11 = (y1 * W + x1) * 3;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const o = (outRow + (xo - bx0)) * 3;
      for (let c = 0; c < 3; c++) {
        outRgb[o + c] = Math.round(
          rgb[p00 + c] * w00 + rgb[p10 + c] * w10 + rgb[p01 + c] * w01 + rgb[p11 + c] * w11,
        );
      }
    }
  }

  const tmpOut = `${file}.proc.png`;
  await sharp(outRgb, { raw: { width: cw, height: ch, channels: 3 } })
    .png({ compressionLevel: 6 })
    .toFile(tmpOut);
  fs.renameSync(tmpOut, file);
  void dpi;
}

/* ------------------------------- scan driver ------------------------------- */

export async function scanPostcard(opts: ScanOptions): Promise<string> {
  const dpi = opts.dpi ?? 300;
  const mode = opts.mode ?? "color";
  const rotationCCW = opts.rotationCCW ?? 90;
  const deviceUri = opts.deviceUri ?? process.env.SCAN_DEVICE_URI ?? DEFAULT_DEVICE_URI;
  const doProcess = opts.process ?? process.env.SCAN_PROCESS !== "0";

  fs.mkdirSync(opts.dir, { recursive: true });
  const { next, out } = nextNumberedOutput(opts.dir);
  const tmp = path.join(opts.dir, `.scan-${next}-${process.pid}.png`);

  try {
    const scan = await run([
      "hp-scan",
      "-d",
      deviceUri,
      "--dest=file",
      "-m",
      mode,
      "-r",
      String(dpi),
      "--size=a4",
      "-f",
      tmp,
    ]);
    if (scan.code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
      const tail = scannerOutputTail(scan.stdout, scan.stderr);
      throw new Error(`hp-scan failed (exit ${scan.code})${tail ? `:\n${tail}` : ""}`);
    }

    // Rotate counter-clockwise first (sips -r takes clockwise degrees).
    if (rotationCCW % 360 !== 0) {
      const cw = (360 - (((rotationCCW % 360) + 360) % 360)) % 360;
      const rot = await run(["sips", "-r", String(cw), tmp]);
      if (rot.code !== 0) throw new Error("rotation failed");
    }

    if (doProcess) {
      await processScannedImage(tmp, dpi);
    }

    // Tag the image with the scan resolution so it prints at the right size.
    await run(["sips", "-s", `dpiWidth=${dpi}`, "-s", `dpiHeight=${dpi}`, tmp]);

    fs.renameSync(tmp, out);
    return out;
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}
