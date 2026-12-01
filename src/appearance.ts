import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Appearance settings of the local pages: theme, logo shape and logo image.
 * Stored in `appearance/appearance.json` and `appearance/logo.<ext>` inside the agent's root.
 * Uses only Node built-in modules so the maintenance program can read the theme too.
 */

export const THEMES = ['system', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

export const LOGO_SHAPES = ['circle', 'square', 'squircle'] as const;
export type LogoShape = (typeof LOGO_SHAPES)[number];

export const LOGO_EXTS = ['png', 'jpg', 'webp'] as const;
export type LogoExt = (typeof LOGO_EXTS)[number];

export const LOGO_MIME: Record<LogoExt, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
};

/** Largest logo file the page accepts: 2 MB. */
export const LOGO_MAX_BYTES = 2 * 1024 * 1024;

export interface Appearance {
  theme: Theme;
  logoShape: LogoShape;
  logo: string | null;
}

export const DEFAULT_APPEARANCE: Appearance = {
  theme: 'system',
  logoShape: 'circle',
  logo: null,
};

const VALID_LOGOS = new Set<string>(LOGO_EXTS.map((ext) => `logo.${ext}`));

export function isTheme(value: unknown): value is Theme {
  return typeof value === 'string' && (THEMES as readonly string[]).includes(value);
}

export function isLogoShape(value: unknown): value is LogoShape {
  return typeof value === 'string' && (LOGO_SHAPES as readonly string[]).includes(value);
}

/** The `appearance/` folder and `appearance.json` path for a root folder. */
export function appearancePaths(root: string): { dir: string; file: string; logoFile(ext: LogoExt): string } {
  const dir = join(root, 'appearance');
  return {
    dir,
    file: join(dir, 'appearance.json'),
    logoFile: (ext) => join(dir, `logo.${ext}`),
  };
}

/**
 * Reads the appearance settings of one root folder.
 * A missing or broken file returns the defaults: system, circle, no logo.
 */
export function readAppearance(root: string): Appearance {
  const p = appearancePaths(root);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p.file, 'utf8'));
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_APPEARANCE };
  }
  const obj = raw as Record<string, unknown>;
  const theme = isTheme(obj.theme) ? obj.theme : DEFAULT_APPEARANCE.theme;
  const logoShape = isLogoShape(obj.logoShape) ? obj.logoShape : DEFAULT_APPEARANCE.logoShape;
  let logo: string | null = null;
  if (typeof obj.logo === 'string' && VALID_LOGOS.has(obj.logo) && existsSync(join(p.dir, obj.logo))) {
    logo = obj.logo;
  }
  return { theme, logoShape, logo };
}

/** Atomically writes a file with mode 0600 inside an existing directory. */
function writeAtomic0600(dir: string, target: string, content: Buffer | string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`);
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

/** Writes `appearance.json` atomically with mode 0600. */
export function writeAppearance(root: string, appearance: Appearance): void {
  const p = appearancePaths(root);
  const text = `${JSON.stringify({ theme: appearance.theme, logoShape: appearance.logoShape, logo: appearance.logo }, null, 2)}\n`;
  writeAtomic0600(p.dir, p.file, text);
}

/** Detects PNG, JPEG or WebP from the first bytes of a file. Returns null for everything else. */
export function detectImageType(bytes: Buffer): { ext: LogoExt; mime: string } | null {
  if (bytes.length >= 8) {
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return { ext: 'png', mime: LOGO_MIME.png };
    }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', mime: LOGO_MIME.jpg };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ext: 'webp', mime: LOGO_MIME.webp };
  }
  return null;
}

/** True when the first bytes look like an SVG or XML document. */
function looksLikeSvg(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
  return head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'));
}

/** Stores a new logo image, removes any older logo with another extension, and updates `appearance.json`. */
export function saveLogo(
  root: string,
  bytes: Buffer,
): { ok: true; appearance: Appearance; ext: LogoExt } | { ok: false; error: string } {
  if (bytes.length === 0) return { ok: false, error: 'The file is empty. Choose a PNG, JPEG or WebP image.' };
  if (bytes.length > LOGO_MAX_BYTES) return { ok: false, error: 'The image is larger than 2 MB.' };
  const detected = detectImageType(bytes);
  if (detected === null) {
    if (looksLikeSvg(bytes)) return { ok: false, error: 'SVG files are not allowed. Choose a PNG, JPEG or WebP image.' };
    return { ok: false, error: 'This file is not a PNG, JPEG or WebP image.' };
  }
  const p = appearancePaths(root);
  const current = readAppearance(root);
  const target = p.logoFile(detected.ext);
  writeAtomic0600(p.dir, target, bytes);
  for (const ext of LOGO_EXTS) {
    if (ext !== detected.ext) rmSync(p.logoFile(ext), { force: true });
  }
  const next: Appearance = { ...current, logo: `logo.${detected.ext}` };
  writeAppearance(root, next);
  return { ok: true, appearance: next, ext: detected.ext };
}

/** Deletes any stored logo file and clears `logo` in `appearance.json`. */
export function deleteLogo(root: string): { appearance: Appearance; removed: boolean } {
  const p = appearancePaths(root);
  const current = readAppearance(root);
  let removed = current.logo !== null;
  for (const ext of LOGO_EXTS) {
    const f = p.logoFile(ext);
    if (existsSync(f)) {
      rmSync(f, { force: true });
      removed = true;
    }
  }
  const next: Appearance = { ...current, logo: null };
  if (removed || existsSync(p.file)) writeAppearance(root, next);
  return { appearance: next, removed };
}

/** Reads the stored logo bytes and content type, or returns null when no valid logo exists. */
export function readLogo(root: string): { bytes: Buffer; mime: string } | null {
  const current = readAppearance(root);
  if (current.logo === null) return null;
  const p = appearancePaths(root);
  try {
    const bytes = readFileSync(join(p.dir, current.logo));
    const detected = detectImageType(bytes);
    if (detected === null) return null;
    return { bytes, mime: detected.mime };
  } catch {
    return null;
  }
}

/** The appearance view returned by page APIs. */
export function appearanceView(root: string): Appearance & { logoUrl: string | null } {
  const a = readAppearance(root);
  return { ...a, logoUrl: a.logo !== null ? '/pages/agent-logo' : null };
}
