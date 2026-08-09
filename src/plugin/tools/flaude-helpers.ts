/**
 * Blessed sandbox helpers exposed as the top-level `flaude.*` parameter
 * inside every `figma_execute` call (NOT `figma.flaude.*` — the real `figma`
 * host object is frozen/sealed by Figma's plugin sandbox, so it can't be
 * mutated to carry a `.flaude` property; see command-handler.ts's `execute`
 * handler, which passes this as a second function parameter instead).
 *
 * Pit-of-success: the CORRECT way to get an icon or a piece of iOS chrome
 * must be shorter to type than hand-drawing one with `figma.createNodeFromSvg`
 * / raw rectangles, or agents default to hand-drawing under time pressure
 * regardless of what the prose rules (ICON BOOTSTRAP, REFERENCE-MATCH MODE)
 * say. These helpers do the search-then-instantiate (and seed-if-missing)
 * dance in one call, so the fast path and the correct path are the same path.
 */

import { seedIosKit } from './ios-kit-seed';
import { reconstructComponent } from './keyboard-reconstruct';
import keyboardLightExport from '../assets/keyboard-light.json';
import keyboardDarkExport from '../assets/keyboard-dark.json';
// The 54 premade core icons, bundled into the plugin EXACTLY like the
// keyboard exports above — the asset ships inside the build. This is what
// makes flaude.icon('home') work with ZERO args in any file: the SVG source
// is always present, so a premade concept can never "fail to place" for lack
// of a get_core_icons round-trip (the exact failure that let a swallowed
// wrong-name call go silent). get_core_icons (server-side) stays the source
// of truth; keep this bundled copy in sync if the core set changes.
import coreIconsBundle from '../assets/core-icons.json';
import coreLogosBundle from '../assets/core-logos.json';

interface CoreIconEntry {
  concept: string;
  name: string;
  svg: string;
}
const CORE_ICONS = coreIconsBundle as Record<string, CoreIconEntry>;

const ICONS_PAGE_NAME = '_Flaude Icons';

function getOrCreateIconsPage(): PageNode {
  const existing = figma.root.children.find(
    (p): p is PageNode => p.type === 'PAGE' && p.name === ICONS_PAGE_NAME
  );
  if (existing) return existing;
  const page = figma.createPage();
  page.name = ICONS_PAGE_NAME;
  return page;
}

/**
 * Reduce a concept name to the thing it actually depicts.
 *
 * `chevron-right`, `chevron-right-thin` and `chevron-right-thin2` are one icon
 * with three names. Must stay in sync with the equivalent normaliser in
 * structural-lint's `near-duplicate-icon-masters`, which REPORTS this defect —
 * here we PREVENT it.
 */
function iconRoot(concept: string): string {
  return concept
    .toLowerCase()
    .replace(/^(ios|app|kb|ui)-/, '')
    .replace(/-(thin|thick|bold|light|filled|outline|circle|square|alt|small|large|solid)\d*$/g, '')
    .replace(/\d+$/, '');
}

async function findIconComponent(concept: string): Promise<ComponentNode | null> {
  // Dynamic-page documents (large files with many pages) require all pages
  // to be loaded before a root-wide findAllWithCriteria scan is allowed.
  await figma.loadAllPagesAsync();
  const matches = figma.root.findAllWithCriteria({ types: ['COMPONENT'] });
  const prefix = `${concept} · `;
  const exact = matches.find((c) => c.name.startsWith(prefix)) as ComponentNode | undefined;
  if (exact) return exact;

  // No exact master. Before seeding a NEW one, check whether this concept is
  // just a renamed twin of a master that already exists — "chevron-right-thin"
  // when "chevron-right" is already in the file.
  //
  // Detecting this after the fact (near-duplicate-icon-masters) was not enough:
  // by the time the lint fires the junk master exists, is instanced across the
  // file, and cleaning it up is manual. Reusing the existing master instead
  // makes the defect unreachable, and is what the caller wanted anyway — they
  // asked for a chevron.
  const root = iconRoot(concept);
  if (root.length >= 3) {
    const twin = matches.find((c) => {
      const name = c.name.split(' · ')[0].trim();
      return name !== concept && iconRoot(name) === root;
    }) as ComponentNode | undefined;
    if (twin) return twin;
  }
  return null;
}

/**
 * Resize an icon INSTANCE so its ARTWORK actually changes size.
 *
 * `instance.resize()` changes the instance's own frame but does NOT scale or
 * reflow its children. An icon master seeded from a 24x24 SVG therefore keeps
 * a 24x24 inner frame after `inst.resize(12,12)`, and because instances do not
 * clip by default it RENDERS at 24x24 — double size, overlapping whatever sits
 * next to it. (Observed in production: stat-card icons rendering over their
 * labels while every reported node size looked correct, which is exactly the
 * kind of defect a bounding-box check cannot see.)
 *
 * `rescale()` scales the whole subtree, which is what "make this icon 12px"
 * means. It only takes a uniform factor, so non-square targets rescale on the
 * dominant axis and then adjust the frame.
 */
function resizeIconInstance(inst: InstanceNode, width: number, height: number): void {
  const from = Math.max(inst.width, inst.height);
  const to = Math.max(width, height);
  if (from > 0 && to > 0 && Math.abs(from - to) > 0.01) {
    // rescale() rejects factors that would produce a sub-pixel node.
    const factor = to / from;
    if (inst.width * factor >= 0.01 && inst.height * factor >= 0.01) {
      inst.rescale(factor);
    }
  }
  if (Math.abs(inst.width - width) > 0.01 || Math.abs(inst.height - height) > 0.01) {
    inst.resize(width, height);
  }
}

/** pluginData key holding the exact SVG a seeded icon master was built from,
 * so a later call can detect that the bundled art changed and self-heal it. */
const ICON_STAMP_KEY = 'flaude:iconStamp';
/** Stamp prefix marking a master seeded from a caller's custom opts.svg — a
 * bundle refresh must never overwrite a deliberate override. */
const CUSTOM_STAMP_PREFIX = 'custom::';

/** Refresh an existing icon master's content + name IN PLACE from new SVG.
 * Existing instances mirror the main component, so they all update too. */
function reseedIconComponent(master: ComponentNode, svg: string, name: string) {
  for (const child of [...master.children]) child.remove();
  const svgNode = figma.createNodeFromSvg(svg);
  master.resize(svgNode.width, svgNode.height);
  master.appendChild(svgNode);
  svgNode.x = 0;
  svgNode.y = 0;
  master.name = name;
}

export interface FlaudeIconOptions {
  /** Optional SVG source + display name to seed a NON-core concept the first
   * time it's used in this file. The 54 premade core concepts do NOT need
   * these — they self-seed from the bundled core-icon set (see CORE_ICONS),
   * exactly like flaude.keyboard() self-seeds from its bundled export. Pass
   * them only for a genuinely custom concept not in the core set, or to
   * deliberately override a core icon's art. */
  svg?: string;
  name?: string;
  size?: number;
  /** RGB object OR a hex string ("#1A1A1A"). Hex is coerced. */
  color?: RGB | string;
  /** Render the glyph SOLID rather than outline — the "favourited"/"selected"
   * state of heart, star, bookmark. Fills vector geometry only. */
  filled?: boolean;
}


/**
 * Accept a hex string wherever an RGB object is expected.
 *
 * The Figma API needs { r, g, b } in 0-1, but everyone writing UI code thinks in
 * "#1A1A1A" — including the design measurements this plugin's own tools return,
 * which report colours as hex. Passing that hex straight through produced
 * `in set_fills: Property "fills" failed validation: Expected object, received
 * string`, an error that names neither the argument nor the fix. Coercing is
 * strictly better than rejecting: there is no ambiguity about what a caller
 * means by "#1A1A1A".
 */
function toRGB(c: RGB | string | undefined): RGB | undefined {
  if (c == null) return undefined;
  if (typeof c !== 'string') return c;
  const hex = c.trim().replace(/^#/, '');
  const full =
    hex.length === 3
      ? hex.split('').map((ch) => ch + ch).join('')
      : hex;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) {
    throw new Error(
      `color "${c}" is not a valid hex colour. Use "#RRGGBB" (or an { r, g, b } object with 0-1 channels).`
    );
  }
  return {
    r: parseInt(full.slice(0, 2), 16) / 255,
    g: parseInt(full.slice(2, 4), 16) / 255,
    b: parseInt(full.slice(4, 6), 16) / 255,
  };
}

export interface FailedIconLookup {
  concept: string;
  message: string;
}

// Root cause (production incident): builder code called flaude.icon("x", ...)
// and flaude.icon("message-circle", ...) \u2014 plausible-sounding but WRONG
// concept names, guessed from memory instead of read from get_core_icons'
// actual 54-name list (the real names are "close" and "chat"). flaudeIcon
// DID throw immediately with a clear message, exactly as designed \u2014 but the
// calling code wrapped the call in `try { ... } catch (e) {}`, which is
// legal, unremarkable-looking JS that silently discarded that message. No
// prose rule ("don't swallow errors") can stop an agent from writing a
// try/catch under time pressure. So: record every failed lookup at module
// scope regardless of whether the caller catches the throw, and
// command-handler.ts's `execute` unconditionally merges these into `_lint`
// after EVERY figma_execute call \u2014 the same "agent code can hide the
// symptom, but not the tool's own record of what it did" pattern
// reference-tracking.ts already uses for skipped screenshots.
const failedIconLookups: FailedIconLookup[] = [];

/** Drains (reads AND clears) failed icon lookups recorded since the last
 * drain \u2014 called once per figma_execute call so `_lint` reports exactly
 * the failures from THIS call, not a growing lifetime backlog. */
export function drainFailedIconLookups(): FailedIconLookup[] {
  return failedIconLookups.splice(0, failedIconLookups.length);
}

/**
 * Search the WHOLE file for an existing `<concept> \u00b7 ...` icon component;
 * if missing, seed it once on the "_Flaude Icons" page — from the bundled
 * core-icon set for any of the 54 premade concepts (zero args needed), or
 * from an explicit `opts.svg`/`opts.name` for a genuinely custom concept.
 * Always returns a fresh createInstance() — never a hand-drawn shape. This is
 * the exact keyboard pattern: bundled asset is the self-seeding fallback, so
 * the correct call (flaude.icon('home')) is also the shortest.
 */
export async function flaudeIcon(concept: string, opts: FlaudeIconOptions = {}): Promise<InstanceNode> {
  let master = await findIconComponent(concept);
  const bundled = CORE_ICONS[concept];

  // Self-heal stale bundled icons. findIconComponent reuses ANY existing
  // `<concept> · …` master, so once a file has seeded an icon it is frozen: a
  // later fix to the bundled art (e.g. `plus` used to be the "Add Circle"
  // glyph WITH a circle, now it's a bare plus) would never reach that file.
  // We stamp every seed with the exact SVG it came from; if a core concept's
  // master was seeded from DIFFERENT bundled art — or is a pre-stamp legacy
  // master (empty stamp) — and the caller isn't deliberately overriding with
  // opts.svg, refresh the master's content + name IN PLACE so every existing
  // instance updates too.
  if (master && bundled && !opts.svg) {
    const stamp = master.getPluginData(ICON_STAMP_KEY);
    if (!stamp.startsWith(CUSTOM_STAMP_PREFIX) && stamp !== bundled.svg) {
      reseedIconComponent(master, bundled.svg, `${concept} · ${bundled.name}`);
      master.setPluginData(ICON_STAMP_KEY, bundled.svg);
    }
  }

  if (!master) {
    // An explicit opts.svg/name override wins; otherwise fall back to the
    // bundled premade set. Only a concept that is NEITHER already-in-file,
    // NOR in the bundle, NOR given an explicit svg (e.g. a typo like 'x' or
    // 'message-circle') reaches the throw — which is correct: that IS an
    // unresolvable icon, and it's still recorded for _lint even if the
    // caller swallows the throw.
    const svg = opts.svg ?? bundled?.svg;
    const name = opts.name ?? bundled?.name;
    if (!svg || !name) {
      // Point at the tool that can actually ANSWER this. `resolve_icon` aliases
      // typos onto real concepts AND falls back to ~2,000 Lucide icons, so it
      // resolves nearly every name that reaches here; `get_core_icons` only
      // lists the 54 bundled ones and cannot help with a genuinely new concept.
      // Naming the wrong tool cost a real build an extra round trip.
      const message =
        `"${concept}" is not one of the ${Object.keys(CORE_ICONS).length} bundled core icons. ` +
        `FIX: call resolve_icon({ concepts: ["${concept}"] }) — it aliases typos ` +
        `onto real concepts (e.g. "x" → "close") and otherwise returns a real ` +
        `Lucide icon — then pass the result through as ` +
        `flaude.icon("${concept}", { svg, name }). Batch every icon you need into ` +
        `that ONE resolve_icon call. Never hand-draw a glyph with ` +
        `figma.createNodeFromSvg.`;
      failedIconLookups.push({ concept, message });
      throw new Error(message);
    }
    const page = getOrCreateIconsPage();
    const svgNode = figma.createNodeFromSvg(svg);
    master = figma.createComponent();
    master.name = `${concept} · ${name}`;
    master.resize(svgNode.width, svgNode.height);
    master.appendChild(svgNode);
    svgNode.x = 0;
    svgNode.y = 0;
    page.appendChild(master);
    // Stamp the source so future calls can detect a stale bundled icon and
    // self-heal it (see the self-heal block above). Custom overrides get a
    // distinct stamp so a bundle refresh never clobbers them.
    master.setPluginData(ICON_STAMP_KEY, opts.svg ? `${CUSTOM_STAMP_PREFIX}${name}` : svg);
  }

  const inst = master.createInstance();
  const size = opts.size ?? 24;
  resizeIconInstance(inst, size, size);
  const coerced = toRGB(opts.color);
  if (coerced) {
    const color = coerced;
    // Recolor EVERY paint-bearing node in the subtree, not just direct
    // children. SVG-seeded icons (figma.createNodeFromSvg) nest their vectors
    // inside a wrapper frame/group, so a direct-children-only pass left those
    // vectors at their baked SVG color (observed: a blue Face ID icon rendered
    // black). findAll walks the whole instance subtree.
    const targets = [inst, ...inst.findAll(() => true)] as SceneNode[];
    for (const node of targets) {
      if ('strokes' in node && Array.isArray(node.strokes) && node.strokes.length > 0) {
        (node as GeometryMixin).strokes = node.strokes.map((s) => (s.type === 'SOLID' ? { ...s, color } : s));
      }
      if ('fills' in node && Array.isArray(node.fills) && node.fills.length > 0) {
        (node as GeometryMixin).fills = node.fills.map((f) => (f.type === 'SOLID' ? { ...f, color } : f));
      }
    }
  }
  // SOLID variant. An outline heart tinted black is still an outline, and the
  // reference's "favourited" state is a FILLED heart — a real, visible
  // difference with no way to ask for it. Hand-fixing it by painting every
  // node with `fills` in the subtree produced a black SQUARE, because that
  // also paints the instance's container frame.
  //
  // Doing it here is safe in a way caller-side code is not: only VECTOR
  // geometry is filled, and its stroke is folded into the fill so the glyph
  // gains weight instead of gaining an outline.
  if (opts.filled) {
    const color = coerced ?? { r: 0, g: 0, b: 0 };
    for (const v of inst.findAll((n) => n.type === 'VECTOR') as VectorNode[]) {
      try {
        v.fills = [{ type: 'SOLID', color }];
        v.strokes = [{ type: 'SOLID', color }];
        // Keep a hairline stroke so thin outline glyphs read as solid rather
        // than collapsing to their (often empty) interior path.
        if (typeof v.strokeWeight === 'number' && v.strokeWeight < 1.5) v.strokeWeight = 1.5;
      } catch {
        /* a locked or exotic vector must not fail the whole icon */
      }
    }
  }
  return inst;
}

// ── BRAND LOGO LIBRARY ────────────────────────────────────────────────────
// Same principle as the icon library: source a brand logo ONCE, bundle it into
// core-logos.json, and every user gets it with zero network lookups forever
// (the plugin sandbox can't fetch anyway). flaude.logo('apple') self-seeds a
// reusable component from the bundle and fills it with the brand color by
// default. A brand not in the bundle must be passed { svg, name } once AND
// added to core-logos.json so the save is permanent + public for all users.
interface CoreLogoEntry { slug: string; name: string; brandColor: string; svg: string; }
const CORE_LOGOS = coreLogosBundle as Record<string, CoreLogoEntry>;
const LOGOS_PAGE_NAME = '_Flaude Logos';

// MUST be async + loadAsync: in a dynamic-page document a page (found OR newly
// created) is not "explicitly loaded", so appending to it — or any later
// command iterating pages — throws "Cannot access children on a page that has
// not been explicitly loaded", which wedged EVERY subsequent command. Loading
// the page here keeps logo-seeding from corrupting document state.
async function getOrCreateLogosPage(): Promise<PageNode> {
  const existing = figma.root.children.find(
    (p): p is PageNode => p.type === 'PAGE' && p.name === LOGOS_PAGE_NAME
  );
  if (existing) { await existing.loadAsync(); return existing; }
  const page = figma.createPage();
  page.name = LOGOS_PAGE_NAME;
  await page.loadAsync();
  return page;
}

function hexToRgb(hex: string): RGB {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

export interface FlaudeLogoOptions {
  /** SVG + display name to seed a brand NOT in core-logos.json (source it once,
   * then also add it to the bundle so the save is permanent for all users). */
  svg?: string;
  name?: string;
  /** Brand hex used as the default fill; falls back to the bundled brandColor. */
  brandColor?: string;
  /** Rendered width in px (height scales to preserve the logo's aspect ratio). */
  size?: number;
  /** Explicit fill override (wins over brandColor) — e.g. white on a dark button.
   * RGB object OR a hex string ("#FFFFFF"). Hex is coerced. */
  color?: RGB | string;
  /** If true, do NOT apply the brand color — leave the glyph its default (black),
   * for cases where the surrounding UI sets the tint. */
  monochrome?: boolean;
}

/**
 * Self-seeding brand logo. Mirrors flaudeIcon: reuse an existing
 * `logo/<brand> · …` master, else seed one from the bundled SVG (or an explicit
 * opts.svg for a new brand). Stamped + self-healing via the SAME mechanism as
 * icons, so a corrected bundled logo propagates to already-seeded files.
 * Defaults the fill to the brand color; pass { color } to override (e.g. a
 * white Apple logo on a black "Continue with Apple" button).
 */
export async function flaudeLogo(brand: string, opts: FlaudeLogoOptions = {}): Promise<InstanceNode> {
  await figma.loadAllPagesAsync();
  const prefix = `logo/${brand} \u00b7 `;
  const matches = figma.root.findAllWithCriteria({ types: ['COMPONENT'] });
  let master = (matches.find((c) => c.name.startsWith(prefix)) as ComponentNode | undefined) ?? null;
  const bundled = CORE_LOGOS[brand];

  // Self-heal a stale bundled logo master in place (see flaudeIcon for the
  // full rationale) so fixes to core-logos.json reach already-seeded files.
  if (master && bundled && !opts.svg) {
    const stamp = master.getPluginData(ICON_STAMP_KEY);
    if (!stamp.startsWith(CUSTOM_STAMP_PREFIX) && stamp !== bundled.svg) {
      reseedIconComponent(master, bundled.svg, `logo/${brand} \u00b7 ${bundled.name}`);
      master.setPluginData(ICON_STAMP_KEY, bundled.svg);
    }
  }

  if (!master) {
    const svg = opts.svg ?? bundled?.svg;
    const name = opts.name ?? bundled?.name;
    if (!svg || !name) {
      throw new Error(
        `"${brand}" is not a bundled brand logo and no { svg, name } was given. ` +
        `Bundled logos: ${Object.keys(CORE_LOGOS).join(', ')}. For a new brand, ` +
        `source its SVG once and pass flaude.logo("${brand}", { svg, name, brandColor }) ` +
        `— then add it to core-logos.json so it is SAVED for all users and never ` +
        `re-sourced.`
      );
    }
    const page = await getOrCreateLogosPage();
    const svgNode = figma.createNodeFromSvg(svg);
    master = figma.createComponent();
    master.name = `logo/${brand} \u00b7 ${name}`;
    master.resize(svgNode.width, svgNode.height);
    master.appendChild(svgNode);
    svgNode.x = 0;
    svgNode.y = 0;
    page.appendChild(master);
    master.setPluginData(ICON_STAMP_KEY, opts.svg ? `${CUSTOM_STAMP_PREFIX}${name}` : svg);
  }

  const inst = master.createInstance();
  const size = opts.size ?? 24;
  const aspect = master.width === 0 ? 1 : master.height / master.width;
  resizeIconInstance(inst, size, Math.max(1, Math.round(size * aspect)));

  // Fill: explicit color wins; otherwise brand color unless monochrome.
  let fill: RGB | null = null;
  if (opts.color) fill = toRGB(opts.color) ?? null;
  else if (!opts.monochrome) {
    const hex = opts.brandColor ?? bundled?.brandColor;
    if (hex) fill = hexToRgb(hex);
  }
  if (fill) {
    const color = fill;
    const targets = [inst, ...inst.findAll(() => true)] as SceneNode[];
    for (const node of targets) {
      if ('fills' in node && Array.isArray(node.fills) && node.fills.length > 0) {
        (node as GeometryMixin).fills = node.fills.map((f) => (f.type === 'SOLID' ? { ...f, color } : f));
      }
      if ('strokes' in node && Array.isArray(node.strokes) && node.strokes.length > 0) {
        (node as GeometryMixin).strokes = node.strokes.map((s) => (s.type === 'SOLID' ? { ...s, color } : s));
      }
    }
  }
  return inst;
}

// ── CROP-FROM-REFERENCE ───────────────────────────────────────────────
// Root cause this kills: crops of real reference imagery (avatars, thumbnails)
// were placed by HAND-TYPING an imageTransform from eyeballed normalized
// offsets — so they repeatedly landed on the wrong part of the image (Telegram's
// avatars came out blank/half). analyze_reference now MEASURES the region box;
// this helper turns that measured box into the correct CROP transform so the
// numbers are never typed by hand. It also matches the region to the node's
// aspect ratio (COVER: center-crop, no distortion), and tags the node so the
// crop-related lints recognize it.

export interface FlaudeCropRegion { x: number; y: number; w: number; h: number }
export interface FlaudeCropOptions {
  /** Image hash to crop from. Either this or fromRef is required. */
  hash?: string;
  /** A REF frame whose first IMAGE fill supplies the hash (convenience). */
  fromRef?: SceneNode;
}

function refImageHash(node: SceneNode): string | null {
  if (!('fills' in node)) return null;
  const fills = (node as GeometryMixin).fills;
  if (!Array.isArray(fills)) return null;
  const img = fills.find((f) => f.type === 'IMAGE') as ImagePaint | undefined;
  return img?.imageHash ?? null;
}

/** Categories of content it is legitimate to CROP from the reference because it
 * genuinely can't be rebuilt or sourced: brand-specific posters, AI-generated
 * art, a specific illustration/marketing image unique to that app. A generic
 * photo of a PERSON / food / place is NOT here — those are placeholders in the
 * real app and must be sourced as REAL stock images (flaude.image), never
 * photocopied out of the reference screenshot. */
export type FlaudeCropReason =
  | 'brand-poster' | 'ai-art' | 'illustration' | 'logo-mark' | 'irreproducible';

/**
 * Crop the measured `region` of a reference image into `node` (COVER, aspect-
 * preserving). RESERVED for genuinely irreproducible brand-specific content —
 * you MUST pass { reason }. Cropping the reference for generic imagery (a
 * person, food, a scene) is photocopying the screenshot, not building the app;
 * source a REAL stock image and use flaude.image instead. A crop with no valid
 * reason is tagged UNJUSTIFIED and the reference-crop-unjustified lint flags it.
 */
export async function flaudeCropFromReference(
  node: SceneNode & GeometryMixin,
  region: FlaudeCropRegion,
  opts: FlaudeCropOptions & { reason?: FlaudeCropReason } = {}
): Promise<SceneNode> {
  const hash = opts.hash ?? (opts.fromRef ? refImageHash(opts.fromRef) : null);
  if (!hash) {
    throw new Error(
      'flaude.crop needs an image: pass { hash } or { fromRef } (a REF frame with an image fill).'
    );
  }
  const image = figma.getImageByHash(hash);
  if (!image) throw new Error(`flaude.crop: no image for hash ${hash}`);
  const { width: imgW, height: imgH } = await image.getSizeAsync();

  // Match the region to the node's aspect ratio (COVER) so faces aren't
  // stretched. Work in image PIXELS, then convert back to normalized.
  const nodeAspect = node.height === 0 ? 1 : node.width / node.height;
  const regPxW = region.w * imgW;
  const regPxH = region.h * imgH;
  const regAspect = regPxH === 0 ? 1 : regPxW / regPxH;

  let { x, y, w, h } = region;
  if (regAspect > nodeAspect) {
    // region too wide — shrink width, keep height, recentre horizontally
    const newW = (regPxH * nodeAspect) / imgW;
    x = x + (w - newW) / 2;
    w = newW;
  } else {
    // region too tall — shrink height, keep width, recentre vertically
    const newH = (regPxW / nodeAspect) / imgH;
    y = y + (h - newH) / 2;
    h = newH;
  }
  // clamp inside the image
  x = Math.max(0, Math.min(1 - w, x));
  y = Math.max(0, Math.min(1 - h, y));

  node.fills = [
    {
      type: 'IMAGE',
      imageHash: hash,
      scaleMode: 'CROP',
      imageTransform: [[w, 0, x], [0, h, y]],
    } as ImagePaint,
  ];
  node.setPluginData('flaude:refCrop', 'true');
  node.setPluginData('flaude:refCropReason', opts.reason ?? 'UNJUSTIFIED');
  return node;
}

// ── REAL SOURCED IMAGE ────────────────────────────────────────────
// The pit-of-success for "I sourced a real photo" (a person, food, a place):
// upload a REAL stock image (the agent curls it, e.g. from Unsplash, and
// createImage(base64)s it) and place it here as an aspect-COVER fill. Tagged
// flaude:realImage — explicitly NOT a reference crop — so the crop lint leaves
// it alone. This is how generic imagery gets into a build: real content, not a
// slice of the reference screenshot.
export interface FlaudeImageOptions { hash: string; scaleMode?: 'FILL' | 'FIT'; }

export async function flaudeImage(
  node: SceneNode & GeometryMixin,
  opts: FlaudeImageOptions
): Promise<SceneNode> {
  const image = figma.getImageByHash(opts.hash);
  if (!image) throw new Error(`flaude.image: no image for hash ${opts.hash}`);
  node.fills = [{ type: 'IMAGE', imageHash: opts.hash, scaleMode: opts.scaleMode ?? 'FILL' } as ImagePaint];
  node.setPluginData('flaude:realImage', 'true');
  node.setPluginData('flaude:refCrop', ''); // ensure not treated as a ref crop
  return node;
}

// ── LIST ROW ───────────────────────────────────────────────────────
// Root cause this kills (two recurring bugs, one source): list rows were built
// by ABSOLUTE-positioning every element with hand-typed x/y — so titles/times
// landed shifted right ("text on the right"), and per-row extras (drag handles)
// were added by a blanket `for every row` loop instead of per-row data (so
// handles appeared on ALL rows when the reference has them on 3). This builds a
// row as a real HORIZONTAL auto-layout — [leading | growing text column | time]
// with an optional right-edge handle — so spacing is COMPUTED, never typed, and
// every per-row extra is driven by explicit data. The correct path is now the
// short path, so hand-positioning a row is never the easy option.

export interface FlaudeRowOptions {
  /** Fixed row width (the list column width). */
  width: number;
  /** Fixed row height; omit to hug content. */
  height?: number;
  /** Leading node (avatar/icon), already built (e.g. via flaude.crop / logo). */
  leading?: SceneNode;
  title: string;
  /** Node placed immediately after the title (e.g. a verified check). */
  titleBadge?: SceneNode;
  /** Preview/subtitle lines under the title. */
  subtitle?: string[];
  /** Top-right timestamp. */
  time?: string;
  /** Node under the time (e.g. an unread-count pill). */
  trailingBadge?: SceneNode;
  /** PER-ROW: draw a right-edge drag handle. Must be set from reference data,
   * NOT a blanket loop — that is the bug this exists to prevent. */
  showHandle?: boolean;
  gap?: number;
  fontFamily?: string;
  titleSize?: number; titleColor?: RGB;
  subSize?: number; subColor?: RGB;
  timeColor?: RGB;
}

// ── iOS FONT RESOLUTION ───────────────────────────────────────────
// The iOS system font family + its weight NAMES vary by environment, which
// silently broke builds: "SF Pro" carries the full weight set
// (Regular/Medium/Semibold/Bold); "SF Pro Display" only Bold/Light/Regular;
// "SF Pro Text" may be empty. The old code assumed "SF Pro Display" + a
// "Semibold" weight and threw "Cannot use unloaded font" when that weight was
// absent. This resolves against what's ACTUALLY installed: pick the first
// candidate family that has real styles, load them, and map any requested
// weight to the nearest available style. Result is env-proof; worst case falls
// back to Inter.

export interface ResolvedIosFont {
  family: string;
  /** Map a canonical weight (Regular|Medium|Semibold|Bold) to an available
   * style name in the chosen family (nearest if the exact weight is absent). */
  weight: (w: string) => string;
}

// Cache so repeated flaude.row / flaude.font calls don't re-query fonts.
let _iosFontCache: ResolvedIosFont | null = null;

export async function resolveIosFont(preferred?: string): Promise<ResolvedIosFont> {
  if (!preferred && _iosFontCache) return _iosFontCache;
  const all = await figma.listAvailableFontsAsync();
  const stylesOf = (family: string) =>
    all.filter((f) => f.fontName.family === family).map((f) => f.fontName.style);

  const candidates = [preferred, 'SF Pro', 'SF Pro Text', 'SF Pro Display', 'Inter', 'Roboto']
    .filter((c): c is string => !!c);
  let family = 'Inter';
  let styles: string[] = [];
  for (const cand of candidates) {
    const s = stylesOf(cand);
    if (s.length > 0) { family = cand; styles = s; break; }
  }
  if (styles.length === 0) styles = stylesOf('Inter');

  // Preferred style name per canonical weight, in descending preference. First
  // one present in `styles` wins; else fall back to Regular, else the first
  // available style. Handles "Semibold" vs "Semi Bold" and missing mid-weights.
  const prefs: Record<string, string[]> = {
    Regular: ['Regular', 'Medium', 'Book'],
    Medium: ['Medium', 'Semibold', 'Semi Bold', 'Regular'],
    Semibold: ['Semibold', 'Semi Bold', 'Bold', 'Medium', 'Regular'],
    Bold: ['Bold', 'Heavy', 'Black', 'Semibold', 'Semi Bold'],
  };
  const has = (s: string) => styles.includes(s);
  const weight = (w: string): string => {
    const chain = prefs[w] ?? [w, 'Regular'];
    for (const s of chain) if (has(s)) return s;
    if (has('Regular')) return 'Regular';
    return styles[0] ?? 'Regular';
  };

  // Preload the four canonical weights we resolve to (dedup).
  const toLoad = new Set(['Regular', 'Medium', 'Semibold', 'Bold'].map(weight));
  for (const st of toLoad) {
    try { await figma.loadFontAsync({ family, style: st }); } catch { /* skip */ }
  }
  const resolved: ResolvedIosFont = { family, weight };
  if (!preferred) _iosFontCache = resolved;
  return resolved;
}

/** Build one list row as HORIZONTAL auto-layout with a growing text column, so
 * the timestamp is pushed to the true right edge by layout math (not a typed x)
 * and handles/badges come only from explicit per-row data. */
export async function flaudeListRow(opts: FlaudeRowOptions): Promise<FrameNode> {
  // Resolve the real iOS system font ROBUSTLY (see resolveIosFont): the family
  // and weight names vary by environment ("SF Pro" carries the full weight set;
  // "SF Pro Display" only Bold/Light/Regular; the old code assumed Semibold
  // existed and threw). This queries what's actually installed and maps each
  // requested weight to the nearest available style, falling back to Inter.
  const font = await resolveIosFont(opts.fontFamily);
  const fam = font.family;
  const semibold = font.weight('Semibold');
  // `fill=true` makes the text stretch to its column and TRUNCATE with an
  // ellipsis instead of pushing the column wider than the row (which is what
  // clipped titles like "John, Wa"). Titles/subtitles in a growing column must
  // fill; a hugging label (time, badge) must not.
  const mk = (s: string, style: string, size: number, color: RGB, fill = false): TextNode => {
    const t = figma.createText();
    const st = style === 'Semi Bold' || style === 'Semibold' ? semibold : font.weight(style);
    t.fontName = { family: fam, style: st };
    t.fontSize = size;
    t.characters = s;
    t.fills = [{ type: 'SOLID', color }];
    if (fill) {
      t.layoutAlign = 'STRETCH';
      t.textAutoResize = 'HEIGHT'; // fixed width from STRETCH, height grows
      t.textTruncation = 'ENDING'; // ellipsis when a single line overflows
    }
    return t;
  };

  const row = figma.createFrame();
  row.name = 'row';
  row.layoutMode = 'HORIZONTAL';
  row.counterAxisAlignItems = 'CENTER';
  row.itemSpacing = opts.gap ?? 12;
  row.fills = [];
  row.resize(opts.width, opts.height ?? 60);
  row.primaryAxisSizingMode = 'FIXED';
  row.counterAxisSizingMode = opts.height ? 'FIXED' : 'AUTO';

  if (opts.leading) row.appendChild(opts.leading);

  // Growing text column: fills the space between leading and the row's right
  // edge, so anything after it is pushed fully right.
  const content = figma.createFrame();
  content.name = 'text';
  content.layoutMode = 'VERTICAL';
  content.itemSpacing = 3;
  content.fills = [];
  content.primaryAxisSizingMode = 'AUTO';
  content.counterAxisSizingMode = 'FIXED'; // width comes from layoutGrow, so
  // children can STRETCH+truncate within it instead of widening the row
  row.appendChild(content);
  content.layoutGrow = 1;

  // Top line: [title (+badge) grows] [time hugs right].
  const top = figma.createFrame();
  top.name = 'topline';
  top.layoutMode = 'HORIZONTAL';
  top.counterAxisAlignItems = 'CENTER';
  top.itemSpacing = 6;
  top.fills = [];
  top.counterAxisSizingMode = 'AUTO';
  top.layoutAlign = 'STRETCH'; // full column width so time is pushed right
  content.appendChild(top);

  const titleWrap = figma.createFrame();
  titleWrap.layoutMode = 'HORIZONTAL';
  titleWrap.counterAxisAlignItems = 'CENTER';
  titleWrap.itemSpacing = 5;
  titleWrap.fills = [];
  titleWrap.primaryAxisSizingMode = 'AUTO';
  titleWrap.counterAxisSizingMode = 'AUTO';
  top.appendChild(titleWrap);
  titleWrap.layoutGrow = 1; // eats the row, pushing the time hard right
  const titleNode = mk(opts.title, 'Semi Bold', opts.titleSize ?? 16, opts.titleColor ?? { r: 0.07, g: 0.07, b: 0.07 }, !opts.titleBadge);
  titleWrap.appendChild(titleNode);
  if (opts.titleBadge) { titleNode.layoutGrow = 1; titleWrap.appendChild(opts.titleBadge); }

  if (opts.time) top.appendChild(mk(opts.time, 'Regular', 12, opts.timeColor ?? { r: 0.66, g: 0.66, b: 0.67 }));

  for (const line of opts.subtitle ?? []) {
    content.appendChild(mk(line, 'Regular', opts.subSize ?? 14, opts.subColor ?? { r: 0.54, g: 0.54, b: 0.56 }, true));
  }
  if (opts.trailingBadge) content.appendChild(opts.trailingBadge);

  // Right-edge drag handle — vertically centered by the row's CENTER alignment.
  // Only when this row's data says so.
  if (opts.showHandle) {
    const h = figma.createFrame();
    h.name = 'handle';
    h.layoutMode = 'VERTICAL';
    h.itemSpacing = 3.5;
    h.fills = [];
    h.primaryAxisSizingMode = 'AUTO';
    h.counterAxisSizingMode = 'AUTO';
    for (let i = 0; i < 3; i++) {
      const ln = figma.createRectangle();
      ln.resize(16, 1.5);
      ln.fills = [{ type: 'SOLID', color: { r: 0.78, g: 0.78, b: 0.8 } }];
      h.appendChild(ln);
    }
    row.appendChild(h);
  }
  return row;
}

async function seededComponent(id: string, label: string): Promise<ComponentNode> {
  // getNodeByIdAsync (not the sync getNodeById) is required for nodes on
  // pages that aren't currently loaded in dynamic-page documents.
  const node = await figma.getNodeByIdAsync(id);
  if (!node || node.type !== 'COMPONENT') {
    throw new Error(`${label} master component missing after seed_ios_kit (id: ${id})`);
  }
  return node;
}

/** Idempotent status bar instance \u2014 never hand-draw signal/wifi/battery glyphs. */
/**
 * Recolour a kit instance for a dark screen.
 *
 * The bundled iOS kit ships LIGHT (black glyphs), because that is what the
 * export captured. On a dark screen every caller therefore had to write the
 * same findAll-and-repaint loop by hand — and the ones who forgot shipped an
 * invisible status bar, which `measure_reference` calls out as the single
 * largest fidelity error we have measured. A boolean is cheaper than a loop
 * everyone has to remember to write.
 */
function themeKitInstance(inst: InstanceNode, theme: 'light' | 'dark'): InstanceNode {
  if (theme !== 'dark') return inst;
  const white: RGB = { r: 1, g: 1, b: 1 };
  for (const node of [inst, ...inst.findAll(() => true)] as SceneNode[]) {
    try {
      if ('fills' in node && Array.isArray(node.fills) && node.fills.length > 0) {
        (node as GeometryMixin).fills = node.fills.map((f) =>
          f.type === 'SOLID' ? { ...f, color: white } : f
        );
      }
      if ('strokes' in node && Array.isArray(node.strokes) && node.strokes.length > 0) {
        (node as GeometryMixin).strokes = node.strokes.map((s) =>
          s.type === 'SOLID' ? { ...s, color: white } : s
        );
      }
    } catch {
      /* one locked layer must not break the whole bar */
    }
  }
  return inst;
}

export interface KitOptions {
  /** 'dark' repaints the kit's black glyphs white. Defaults to 'light'. */
  theme?: 'light' | 'dark';
}

export async function flaudeStatusBar(opts: KitOptions = {}): Promise<InstanceNode> {
  const { componentIds } = await seedIosKit();
  const master = await seededComponent(componentIds.statusBar, 'Status bar');
  return themeKitInstance(master.createInstance(), opts.theme ?? 'light');
}

/** Idempotent home indicator instance — never hand-draw the pill rectangle. */
export async function flaudeHomeIndicator(opts: KitOptions = {}): Promise<InstanceNode> {
  const { componentIds } = await seedIosKit();
  const master = await seededComponent(componentIds.homeIndicator, 'Home indicator');
  return themeKitInstance(master.createInstance(), opts.theme ?? 'light');
}

// Real, full Apple keyboard (with Suggestion bar + Emoji/Mic row), bundled
// with the plugin as a JSON_REST_V1 export (see keyboard-reconstruct.ts for
// why JSON instead of SVG: SVG would flatten real text/layer-structure).
// Works in ANY file, immediately — no manual per-file Figma setup required,
// unlike the earlier search-only approach. Search by name first (fast path,
// reuse if this file already seeded one); only reconstruct from the bundle
// if missing. Never hand-draw a keyboard with rectangles/text.
const KEYBOARD_LIGHT_NAME = 'ios-keyboard-full · Light';
const KEYBOARD_DARK_NAME = 'ios-keyboard-full · Dark';
const KEYBOARD_PAGE_NAME = '_Flaude iOS Kit';

async function findKeyboardComponent(name: string): Promise<ComponentNode | null> {
  await figma.loadAllPagesAsync();
  const matches = figma.root.findAllWithCriteria({ types: ['COMPONENT'] });
  return (matches.find((c) => c.name === name) as ComponentNode | undefined) ?? null;
}

function getOrCreateKeyboardPage(): PageNode {
  const existing = figma.root.children.find(
    (p): p is PageNode => p.type === 'PAGE' && p.name === KEYBOARD_PAGE_NAME
  );
  if (existing) return existing;
  const page = figma.createPage();
  page.name = KEYBOARD_PAGE_NAME;
  return page;
}

export interface FlaudeKeyboardOptions {
  /** Default: 'Light'. Use 'Dark' on dark-background screens. */
  mode?: 'Light' | 'Dark';
  /**
   * Suggestion-bar contents. The bundled export was captured in a PASSWORD
   * AUTOFILL context, so out of the box every keyboard says "password for this
   * website — Passwords" and an iCloud address. On a search or chat screen that
   * is simply wrong text, and it is wrong in the most visible strip of the
   * component. Pass words to show, or `false` to blank the bar.
   */
  suggestions?: string[] | false;
  /** Bottom-left modifier label. Real keyboards show "123"; the capture shows "ABC". */
  switchLabel?: string;
  /**
   * Bottom-row layout. The bundle was captured on an EMAIL field, so its space
   * bar is split into `space | @ | .` — wrong on every other screen, and
   * visually obvious. 'text' merges those back into one full-width space bar.
   * Default 'text', because email fields are the rare case.
   */
  layout?: 'text' | 'email';
  /** Return-key label: 'return' | 'search' | 'go' | 'send' | 'done' | 'Join' ... */
  returnLabel?: string;
  /**
   * Absolute y (in the PARENT's coordinates) where the first row of KEYS should
   * sit. The bundle's frame includes a suggestion bar and an emoji/mic row, so
   * aligning the frame's top or bottom to a measured keyboard region puts every
   * key tens of pixels out. Aligning the key grid is what actually matters, and
   * is what `measure_element` gives you when you measure the top key row.
   */
  keysTopAt?: number;
  /**
   * Tint the return key (iOS colours it blue when it is the primary action, e.g.
   * a search field). Hex string.
   */
  returnFill?: string;
}

/**
 * Instance of the real, full Apple keyboard component (with Suggestion bar +
 * Emoji/Mic row) — never a hand-drawn substitute, never a partial keyboard
 * missing the emoji/mic row. Bundled with the plugin, so it works in every
 * file: searches the current file first, and seeds a real reconstructed
 * component (once, idempotently) from the bundled export if missing.
 */
/**
 * Adapt the bundled keyboard to the screen it is actually on.
 *
 * The bundle is one real capture, which means it carries that capture's
 * CONTEXT: an autofill suggestion bar and an email-style bottom row. Measured
 * on a Notion search screen, the un-adapted keyboard left a 30% mismatch band —
 * the single worst region on the screen — purely from wrong strings in the
 * suggestion bar and bottom row.
 *
 * Patching the instance is the right layer: callers get a keyboard that matches
 * their screen without anyone hand-drawing keys, and the artwork stays real.
 */
async function adaptKeyboard(inst: InstanceNode, opts: FlaudeKeyboardOptions): Promise<void> {
  const setText = async (node: TextNode, value: string) => {
    const fn = node.fontName;
    if (fn === figma.mixed) return;
    await figma.loadFontAsync(fn as FontName);
    node.characters = value;
  };

  if (opts.suggestions !== undefined) {
    const bar = inst.findOne((n) => n.name === 'Suggestion') as SceneNode | null;
    if (bar) {
      if (opts.suggestions === false) {
        // RECLAIM the row's height, don't just hide it.
        //
        // Merely setting visible=false leaves the 33px gap, so every key row
        // sits 33px lower than the reference and the whole keyboard is that
        // much too tall. Measured on a search screen, that misalignment was a
        // 30% mismatch band across the bottom third — the worst region on the
        // screen — even though every key was correct.
        // Hide the row only. Two stronger approaches were tried and measured:
        // shifting the other rows up throws ("This property cannot be
        // overridden in an instance"), and cropping the instance from the top
        // clips the bottom key rows and made the diff far worse (6.8% -> 13.5%).
        // A component instance simply cannot be re-laid-out from outside.
        //
        // What remains useful is removing the wrong autofill text, and letting
        // the caller align the KEY GRID rather than the frame — see keysTopAt.
        bar.visible = false;
      } else {
        const texts = (bar as ChildrenMixin).findAll?.((n) => n.type === 'TEXT') as TextNode[] | undefined;
        let i = 0;
        for (const t of texts ?? []) {
          // Leave the trailing glyph key (a symbol, not a word) alone.
          if (t.characters.length <= 2) continue;
          await setText(t, opts.suggestions[i] ?? '');
          i++;
        }
      }
    }
  }

  // Merge the split email space bar back into one key.
  if ((opts.layout ?? 'text') === 'text') {
    const space = inst.findOne((n) => n.name === 'Space' && 'children' in n) as FrameNode | null;
    if (space && 'children' in space) {
      const kids = space.children as readonly SceneNode[];
      const main = kids.find((k) => k.name === 'Space');
      const extras = kids.filter((k) => k.name === '@' || k.name === '.');
      if (main && extras.length > 0) {
        // Width IS settable on an instance child even though y is not, so the
        // main key can absorb the space the @ and . keys vacate.
        const right = Math.max(...extras.map((e) => e.x + e.width));
        for (const e of extras) e.visible = false;
        try {
          if ('resize' in main) (main as FrameNode).resize(right - main.x, main.height);
        } catch {
          /* if the width is locked, a hidden @/. is still much closer */
        }
      }
    }
  }

  if (opts.switchLabel) {
    const sw = inst.findOne((n) => n.name === 'Keyboard Switch');
    const t = sw && 'findOne' in sw ? ((sw as ChildrenMixin).findOne?.((n) => n.type === 'TEXT') as TextNode | null) : null;
    if (t) await setText(t, opts.switchLabel);
  }

  const ret = inst.findOne((n) => n.name === 'Return');
  if (ret) {
    if (opts.returnLabel) {
      const t = (ret as ChildrenMixin).findOne?.((n) => n.type === 'TEXT') as TextNode | null;
      if (t) await setText(t, opts.returnLabel);
    }
    if (opts.returnFill) {
      const hex = opts.returnFill.replace('#', '');
      const color: RGB = {
        r: parseInt(hex.slice(0, 2), 16) / 255,
        g: parseInt(hex.slice(2, 4), 16) / 255,
        b: parseInt(hex.slice(4, 6), 16) / 255,
      };
      for (const n of [ret, ...((ret as ChildrenMixin).findAll?.(() => true) ?? [])] as SceneNode[]) {
        if (n.type === 'TEXT') continue;
        if ('fills' in n && Array.isArray(n.fills) && n.fills.length > 0) {
          (n as GeometryMixin).fills = n.fills.map((f) => (f.type === 'SOLID' ? { ...f, color } : f));
        }
      }
      const t = (ret as ChildrenMixin).findOne?.((n) => n.type === 'TEXT') as TextNode | null;
      if (t) t.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];
    }
  }
}

export async function flaudeKeyboard(opts: FlaudeKeyboardOptions = {}): Promise<InstanceNode> {
  const mode = opts.mode ?? 'Light';
  const name = mode === 'Dark' ? KEYBOARD_DARK_NAME : KEYBOARD_LIGHT_NAME;

  let master = await findKeyboardComponent(name);
  if (!master) {
    const exported = mode === 'Dark' ? keyboardDarkExport : keyboardLightExport;
    const page = getOrCreateKeyboardPage();
    master = await reconstructComponent(exported as never, page);
    master.name = name;
  }

  const inst = master.createInstance();
  await adaptKeyboard(inst, opts);
  if (typeof opts.keysTopAt === 'number') {
    const keys = inst.findOne((n) => n.name === 'Keys');
    if (keys) inst.y = opts.keysTopAt - keys.y;
  }
  return inst;
}

/**
 * Everything exposed under the top-level `flaude.*` sandbox parameter.
 * Kept as a single object so command-handler.ts can pass it in one line.
 */
export const flaudeHelpers = {
  icon: flaudeIcon,
  logo: flaudeLogo,
  crop: flaudeCropFromReference,
  image: flaudeImage,
  row: flaudeListRow,
  font: resolveIosFont,
  statusBar: flaudeStatusBar,
  homeIndicator: flaudeHomeIndicator,
  keyboard: flaudeKeyboard,
};
