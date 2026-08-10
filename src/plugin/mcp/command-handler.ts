/**
 * MCP Command Handler
 *
 * Routes commands from the MCP server to Figma Plugin API operations.
 * This is where the magic happens - external Claude can control Figma.
 */

import {
  getFileStructure,
  getSelection,
  getNodeDetails,
  searchNodes,
  getAllTextNodes,
  exportFramePreview,
  checkLayoutConsistency,
  importHTML,
  studyFrame,
  auditComponents,
  getTextConstraints,
  prepareToDesign,
  getDesignRules,
  createFrame,
  createText,
  createRectangle,
  duplicateNode,
  moveNode,
  modifyNode,
  resizeNode,
  updateText,
  deleteNode,
  groupNodes,
  createScreenFromState,
  validateAgainstSchema,
  anchorBelow,
  centerInParent,
  centerOnSibling,
  makeHugPillButton,
  verifyLayout,
} from '../tools/edit-tools';
import { seedIosKit } from '../tools/ios-kit-seed';
import { extractBrandStyles } from '../tools/extract-brand-styles';
import { compactFindings, runStructuralLint, tierFindings } from '../tools/structural-lint';
import { flaudeHelpers, drainFailedIconLookups } from '../tools/flaude-helpers';
import {
  recordScreenshot,
  checkReferenceCaptured,
  checkPixelDiffMissing,
  recordComparisonMarker,
  checkReviewMissing,
  recordReviewMarker,
  checkBuiltFromMemory,
  REF_REGIONS_KEY,
  recordDiffResult,
  getPairVerdict,
  isPairReviewed,
  checkFidelityBar,
  checkIosFont,
} from '../tools/reference-tracking';
import {
  recordFindings,
  summarizeLedger,
  recordDefect,
  proposePrevention,
  recordReviewerMiss,
  getReviewerSharpening,
} from '../tools/error-ledger';
import { applyBuildBatch, setReferenceProvider } from './dsl-apply';
import { planBuild, chunkOps } from './dsl-compiler-plan';
import type { BuildBatch } from './dsl-compiler-plan';

// Wire the DSL applier's crop-from-reference provider once, at module load.
// A schema image with source {from:"ref", crop:[...]} resolves its bytes here:
// find the node named by `ref` (a node id, or a "REF / ..." frame), and return
// the raw bytes of its first IMAGE fill. `ref` undefined can't be resolved
// without screen context in v1, so it throws loudly (never a silent grey rect).
setReferenceProvider(async (ref?: string): Promise<Uint8Array> => {
  if (!ref) {
    throw new Error(
      'image source {from:"ref"} needs an explicit `ref` in v1 (a node id or "REF / <Screen>" frame name) — the screen-tracked default reference is not yet wired'
    );
  }
  await figma.loadAllPagesAsync();
  let node =
    (await figma.getNodeByIdAsync(ref).catch(() => null)) ??
    figma.currentPage.findOne((n) => n.name === ref) ??
    figma.root.findOne((n) => n.name === ref);
  if (!node || !('fills' in node)) {
    throw new Error(`reference "${ref}" not found or has no fills`);
  }
  const fills = (node as GeometryMixin).fills;
  const img = Array.isArray(fills)
    ? fills.find((f): f is ImagePaint => f.type === 'IMAGE' && !!f.imageHash)
    : undefined;
  if (!img || !img.imageHash) {
    throw new Error(`reference "${ref}" has no image fill to crop from`);
  }
  const image = figma.getImageByHash(img.imageHash);
  if (!image) throw new Error(`image hash for "${ref}" not resolvable`);
  return image.getBytesAsync();
});

type CommandHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

const COMMAND_HANDLERS: Record<string, CommandHandler> = {
  // SCHEMA-FIRST BUILD (DSL). Deliberately NOT wrapped by the execute-path
  // auto-lint: validation already happened server-side, and per-batch lint
  // noise defeats the purpose. Each batch is idempotent + acked.
  build_batch: (params) => applyBuildBatch(params as unknown as BuildBatch),

  // COPY -> INSERT. Rebuild a whole screen from a DSL doc that the UI already
  // fetched from the website (main can't fetch). This is the local, one-shot
  // version of the server's batch drive: plan a full build (prev=null),
  // chunk it, and apply every batch through the SAME idempotent applier as
  // build_batch. Returns the created frame + node ids so the caller can report
  // real, editable layers landed (never a screenshot).
  insert_screen: (params) => insertScreen(params.doc),

  // SCHEMA READ-BACK. Answers the question the DSL cannot: after the agent
  // repairs a schema-built screen with raw figma_execute, WHAT DOES THE SCHEMA
  // NO LONGER KNOW?
  //
  // `applyBuildBatch` is write-only. Schema -> canvas, never canvas -> schema.
  // So the moment a repair lands, the schema stops describing the screen, and
  // the next `build_from_schema` silently reverts that repair. That is why ~60%
  // of build work leaked into raw JS and never came back: the escape hatch is
  // not a safety valve, it is a leak.
  //
  // This walks a built screen and classifies every node against its DSL id:
  //   tracked   - carries flaude:dslId, the schema owns it
  //   orphaned  - has a dslId but was mutated outside the schema (drifted)
  //   untracked - created by raw JS, invisible to the schema entirely
  // plus per-node drift for tracked nodes whose live geometry no longer matches
  // what the schema last applied.
  //
  // Deliberately a REPORT, not a reconstruction: emitting a plausible-looking
  // schema that silently dropped a gradient would be worse than saying so.
  // PLACE CROPPED IMAGERY. Receives raw PNG bytes cut server-side out of the
  // reference and turns them into real Figma image fills.
  //
  // The bytes arrive here directly from the server and are NEVER returned to the
  // model: a single 130x125 crop is ~40KB, which would be ~14k tokens of base64
  // the agent cannot read anyway. Piping them plugin-side makes cropping a real
  // photo CHEAPER than describing it.
  //
  // Exists because the image policy ("crop genuine content imagery, never UI
  // chrome") had no tool behind it, so photos became flat rectangles — measured
  // as two ~25% pixel-diff bands that no iteration could remove.
  place_crops: async (params) => {
    const crops = (params.crops ?? []) as Array<{
      name: string;
      base64: string;
      w: number;
      h: number;
      parentNodeId?: string;
      targetNodeId?: string;
      cornerRadius?: number;
      x?: number;
      y?: number;
    }>;
    if (!Array.isArray(crops) || crops.length === 0) {
      throw new Error('`crops` must be a non-empty array');
    }
    const out: Array<{ name: string; nodeId: string; mode: string }> = [];
    for (const c of crops) {
      const bytes = figma.base64Decode(c.base64);
      const img = figma.createImage(bytes);
      const paint: ImagePaint = { type: 'IMAGE', scaleMode: 'FILL', imageHash: img.hash };

      // Replacing a placeholder in place keeps the caller's existing layout,
      // constraints and parenting — far safer than deleting and re-creating.
      if (c.targetNodeId) {
        const target = await figma.getNodeByIdAsync(c.targetNodeId);
        if (target && 'fills' in target) {
          (target as GeometryMixin).fills = [paint];
          out.push({ name: c.name, nodeId: target.id, mode: 'filled-existing' });
          continue;
        }
      }

      const rect = figma.createRectangle();
      rect.name = c.name;
      rect.resize(Math.max(1, c.w), Math.max(1, c.h));
      rect.fills = [paint];
      if (typeof c.cornerRadius === 'number') rect.cornerRadius = c.cornerRadius;
      // Default the new node to the coordinates the region was cut FROM. When
      // you crop a reference you are reproducing that reference, so the region's
      // own position is the only sensible default — landing every crop at 0,0
      // stacks them in the corner and forces a second call just to move them.
      if (typeof c.x === 'number') rect.x = c.x;
      if (typeof c.y === 'number') rect.y = c.y;
      let parent: BaseNode | null = null;
      if (c.parentNodeId) parent = await figma.getNodeByIdAsync(c.parentNodeId);
      if (parent && 'appendChild' in parent) {
        (parent as ChildrenMixin).appendChild(rect);
      } else {
        figma.currentPage.appendChild(rect);
      }
      out.push({ name: c.name, nodeId: rect.id, mode: 'created' });
    }
    return { placed: out.length, nodes: out };
  },

  // FLATTEN A SCREEN INTO COMPARABLE FACTS.
  //
  // Feeds the restyle check: same tree walked before and after, so a diff can
  // tell "recoloured" from "rebuilt". Positions are relative to the SCREEN
  // root, not each node's parent, so two trees compare on equal terms even if
  // an intermediate frame moved.
  //
  // Paths are INDEX TRAILS ("0/2/1"), not names, because a rebrand legitimately
  // renames layers and a name-keyed diff would then report every node as
  // deleted-and-added.
  node_facts: async (params) => {
    const nodeId = params.nodeId as string;
    if (!nodeId) throw new Error('`nodeId` is required');
    await figma.currentPage.loadAsync();
    const root = await figma.getNodeByIdAsync(nodeId);
    if (!root || !('children' in root)) {
      throw new Error(`Node not found or has no children: ${nodeId}`);
    }
    const rootBox = (root as FrameNode).absoluteBoundingBox;
    const ox = rootBox?.x ?? 0;
    const oy = rootBox?.y ?? 0;

    const hex = (c: RGB) =>
      '#' +
      [c.r, c.g, c.b]
        .map((v) => Math.round(v * 255).toString(16).padStart(2, '0'))
        .join('')
        .toUpperCase();

    const solidOf = (paints: readonly Paint[] | typeof figma.mixed): string | undefined => {
      if (paints === figma.mixed || !Array.isArray(paints)) return undefined;
      const p = paints.find((x) => x.type === 'SOLID' && x.visible !== false) as SolidPaint | undefined;
      return p ? hex(p.color) : undefined;
    };

    /**
     * The colours a surface actually presents, INCLUDING gradients.
     *
     * Reading only solid fills treats a gradient-filled button as transparent,
     * so contrast gets measured against whatever is behind it. Observed on a
     * real rebrand: white text on a cyan-to-blue gradient CTA was reported as
     * 1.1:1 against the page and flagged as unreadable, when it is fine.
     *
     * Gradients are precisely what a rebrand introduces, so a check that cannot
     * see them fails exactly when it is needed. Every stop is returned and the
     * WORST contrast wins — text must be legible over the whole sweep, not just
     * the flattering end.
     */
    const surfaceColors = (paints: readonly Paint[] | typeof figma.mixed): string[] => {
      if (paints === figma.mixed || !Array.isArray(paints)) return [];
      const out: string[] = [];
      for (const p of paints) {
        if (p.visible === false) continue;
        if (p.type === 'SOLID') out.push(hex(p.color));
        else if (p.type.startsWith('GRADIENT')) {
          for (const st of (p as GradientPaint).gradientStops) out.push(hex(st.color));
        }
      }
      return out;
    };

    // WCAG relative luminance + contrast, so the check can enforce that a
    // readable source stays readable.
    const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
    const lum = (h: string) => {
      const n = parseInt(h.slice(1), 16);
      const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => lin(v / 255));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: string, b: string) => {
      const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
      return (x + 0.05) / (y + 0.05);
    };

    const out: Array<Record<string, unknown>> = [];
    const visit = (n: SceneNode, path: string, inheritedBg: string[]) => {
      const box = n.absoluteBoundingBox;
      const fill = 'fills' in n ? solidOf(n.fills as readonly Paint[]) : undefined;
      const stroke = 'strokes' in n ? solidOf(n.strokes as readonly Paint[]) : undefined;
      const radius =
        'cornerRadius' in n && typeof n.cornerRadius === 'number' ? n.cornerRadius : undefined;

      const rec: Record<string, unknown> = {
        path,
        type: n.type,
        name: n.name,
        x: box ? Math.round((box.x - ox) * 10) / 10 : 0,
        y: box ? Math.round((box.y - oy) * 10) / 10 : 0,
        w: box ? Math.round(box.width * 10) / 10 : 0,
        h: box ? Math.round(box.height * 10) / 10 : 0,
      };
      if (fill) rec.fill = fill;
      if (stroke) rec.stroke = stroke;
      if (radius !== undefined) rec.radius = radius;

      if (n.type === 'TEXT') {
        const t = n as TextNode;
        rec.text = t.characters;
        if (t.fontName !== figma.mixed) {
          rec.fontFamily = (t.fontName as FontName).family;
          rec.fontStyle = (t.fontName as FontName).style;
        }
        if (t.fontSize !== figma.mixed) rec.fontSize = t.fontSize as number;
        // Worst contrast across every colour the backdrop presents.
        const ink = fill;
        if (ink && inheritedBg.length > 0) {
          const worst = Math.min(...inheritedBg.map((bg) => contrast(ink, bg)));
          rec.contrast = Math.round(worst * 10) / 10;
        }
      }

      out.push(rec);

      if ('children' in n) {
        const own = 'fills' in n ? surfaceColors(n.fills as readonly Paint[]) : [];
        const bg = own.length > 0 ? own : inheritedBg;
        (n.children as readonly SceneNode[]).forEach((c, i) => visit(c, `${path}/${i}`, bg));
      }
    };

    const rootBg = 'fills' in root ? surfaceColors((root as FrameNode).fills as readonly Paint[]) : [];
    (root as FrameNode).children.forEach((c, i) => visit(c, String(i), rootBg));

    return { nodeId, count: out.length, nodes: out };
  },

  screen_schema_state: async (params) => {
    const nodeId = params.nodeId as string;
    if (!nodeId) throw new Error('`nodeId` is required');
    const root = await figma.getNodeByIdAsync(nodeId);
    if (!root || !('children' in root)) {
      throw new Error(`Node not found or has no children: ${nodeId}`);
    }

    const tracked: Array<{ dslId: string; name: string; type: string }> = [];
    const untracked: Array<{ id: string; name: string; type: string; path: string }> = [];
    const drifted: Array<{ dslId: string; name: string; changes: string[] }> = [];

    const visit = (n: SceneNode, path: string) => {
      const dslId = n.getPluginData('flaude:dslId');
      const applied = n.getPluginData('flaude:appliedProps');
      if (dslId) {
        tracked.push({ dslId, name: n.name, type: n.type });
        if (applied) {
          // Compare live geometry against what the applier last wrote.
          try {
            const was = JSON.parse(applied) as Record<string, number>;
            const changes: string[] = [];
            const check = (key: 'width' | 'height' | 'x' | 'y', live: number) => {
              const before = was[key];
              if (typeof before === 'number' && Math.abs(before - live) > 1) {
                changes.push(`${key}: schema ${Math.round(before)} -> canvas ${Math.round(live)}`);
              }
            };
            check('width', n.width);
            check('height', n.height);
            check('x', n.x);
            check('y', n.y);
            if (changes.length > 0) drifted.push({ dslId, name: n.name, changes });
          } catch {
            /* unparseable stamp: diagnostic only, never crash the audit */
          }
        }
      } else {
        // Any unstamped node is invisible to the schema — INCLUDING one nested
        // inside a tracked stack. That nesting is precisely the common case:
        // the agent appends a repair into an existing schema-built container.
        // Suppressing it (an earlier version of this code did) hid the exact
        // leak this tool exists to find.
        untracked.push({ id: n.id, name: n.name, type: n.type, path });
      }
      // Don't descend into instances or text: their children are internals of a
      // component/glyph, not schema-authored content.
      if ('children' in n && n.type !== 'INSTANCE') {
        for (const c of n.children) visit(c, `${path}/${n.name}`);
      }
    };
    for (const c of (root as FrameNode).children) visit(c, root.name);

    const total = tracked.length + untracked.length;
    return {
      nodeId,
      screenName: root.name,
      trackedCount: tracked.length,
      untrackedCount: untracked.length,
      driftedCount: drifted.length,
      /** 0-1. Fraction of nodes the schema can actually see. */
      schemaCoverage: total === 0 ? 1 : Math.round((tracked.length / total) * 100) / 100,
      untracked: untracked.slice(0, 40),
      drifted: drifted.slice(0, 40),
      // Measured behaviour, not a guess (verified live against the applier):
      //  - Untracked nodes SURVIVE a rebuild: upsert never removes children it
      //    does not know about. They are invisible, not doomed.
      //  - A repaired TRACKED node loses EVERY raw edit the moment the schema
      //    diff touches it for ANY reason — upsert is declarative and re-asserts
      //    all props. Changing one unrelated prop (padding) was enough to wipe a
      //    hand-applied gradient and corner radius.
      //  - An IDENTICAL re-send is a true no-op (diff is schema-vs-schema), so
      //    the danger is the next REVISION, not the next build.
      verdict:
        untracked.length === 0 && drifted.length === 0
          ? 'SCHEMA IS SOURCE OF TRUTH — it describes every node here; revise freely.'
          : [
              `SCHEMA IS PARTIAL — it describes ${tracked.length}/${total} nodes.`,
              untracked.length > 0 &&
                `${untracked.length} node(s) exist only on canvas. They will SURVIVE a rebuild but the schema cannot see, move, or restyle them — and no future revision will ever include them.`,
              drifted.length > 0 &&
                `${drifted.length} tracked node(s) carry raw edits. These are LOST as soon as any revision touches that node, even for an unrelated prop: upsert re-asserts every property.`,
              'To keep the repairs permanent, express them in the schema. To keep iterating without losing them, stay on derive_screen/figma_execute.',
            ]
              .filter(Boolean)
              .join(' '),
    };
  },

  // DSL NODE GEOMETRY. For every node in a built screen that carries a
  // "flaude:dslId" (i.e. was placed by the schema applier), report its
  // vertical extent RELATIVE TO THE SCREEN FRAME's top. The server intersects
  // these bands with a pixel-diff's worst-bands to name the failing DSL node
  // ids in a FAIL verdict — turning "band 3 differs" into "fix `hero-title`".
  // Additive and read-only: inert unless the connected server calls it.
  screen_geometry: async (params) => {
    const nodeId = params.nodeId as string;
    if (!nodeId) throw new Error('`nodeId` is required');
    const root = await figma.getNodeByIdAsync(nodeId);
    if (!root || !('absoluteTransform' in root)) {
      throw new Error(`Node not found or not a scene node: ${nodeId}`);
    }
    const frame = root as FrameNode;
    const frameY = frame.absoluteTransform[1][2];
    const nodes: Array<{ dslId: string; name: string; absY: number; height: number }> = [];
    const visit = (n: SceneNode) => {
      const dslId = n.getPluginData('flaude:dslId');
      if (dslId) {
        nodes.push({
          dslId,
          name: n.name,
          absY: Math.round(n.absoluteTransform[1][2] - frameY),
          height: Math.round(n.height),
        });
      }
      if ('children' in n) for (const c of n.children) visit(c);
    };
    visit(frame);
    return { nodeId, frameHeight: Math.round(frame.height), nodes };
  },

  // REVIEW GATE. Clears the `built-without-review` lint for one (ref, built)
  // pair. The review orchestration calls this ONLY after the visual reviewer
  // has run and its fixes were applied (or it returned MATCH) — never on a bare
  // screenshot — so the gate reflects an actual review→fix pass, not intent.
  record_review_pass: async (params) => {
    const refNodeId = params.refNodeId as string;
    const builtNodeId = params.builtNodeId as string;
    if (!refNodeId || !builtNodeId) {
      throw new Error('`refNodeId` and `builtNodeId` are both required');
    }
    await recordReviewMarker(`${refNodeId}::${builtNodeId}`);
    return { ok: true, verdict: (params.verdict as string) ?? null };
  },

  // Stamp a REF frame with its deterministically-measured content-region count
  // (called by the Pro `analyze_reference` tool after it measures the PNG), so
  // the plugin-side checkBuiltFromMemory lint can compare a build against how
  // much the reference actually contains — without image libraries plugin-side.
  // Record a real pixel-diff RESULT for a (ref, built) pair. Called by the Pro
  // compare_to_reference tool after compareImages computes the binding verdict,
  // so the plugin's checkFidelityBar lint keeps a FAILED screen "not done"
  // until the pixels actually match the reference. Verdict is code, not opinion.
  record_diff_result: async (params) => {
    const refNodeId = params.refNodeId as string;
    const builtNodeId = params.builtNodeId as string;
    const mismatch = params.mismatch as number;
    const pass = params.pass as boolean;
    if (!refNodeId || !builtNodeId || typeof mismatch !== 'number' || typeof pass !== 'boolean') {
      throw new Error('`refNodeId`, `builtNodeId`, numeric `mismatch`, boolean `pass` all required');
    }
    await recordDiffResult(`${refNodeId}::${builtNodeId}`, mismatch, pass);
    return { ok: true, pass, mismatch };
  },

  stamp_reference_analysis: async (params) => {
    const nodeId = params.nodeId as string;
    const regionCount = params.regionCount as number;
    if (!nodeId || typeof regionCount !== 'number') {
      throw new Error('`nodeId` and numeric `regionCount` are required');
    }
    const node = await figma.getNodeByIdAsync(nodeId);
    if (!node) throw new Error(`node ${nodeId} not found`);
    (node as SceneNode).setPluginData(REF_REGIONS_KEY, String(Math.round(regionCount)));
    return { ok: true, nodeId, regionCount: Math.round(regionCount) };
  },

  // READ COMMANDS
  get_file_structure: () => getFileStructure(),
  get_selection: () => getSelection(),
  get_node_details: (params) => getNodeDetails(params.nodeId as string),
  search_nodes: (params) => searchNodes(
    params.pattern as string,
    params.nodeType as string | undefined
  ),

  // DEEP ANALYSIS COMMANDS
  get_all_text_nodes: (params) => getAllTextNodes({
    nodeId: params.nodeId as string,
  }),

  export_frame_preview: async (params) => exportFramePreview({
    nodeId: params.nodeId as string,
    scale: params.scale as number | undefined,
    format: params.format as 'PNG' | 'JPG' | 'SVG' | undefined,
  }),

  check_layout_consistency: (params) => checkLayoutConsistency({
    nodeId: params.nodeId as string,
  }),

  // HTML IMPORT COMMAND
  import_html: async (params) => importHTML({
    html: params.html as string,
    parentId: params.parentId as string | undefined,
    x: params.x as number | undefined,
    y: params.y as number | undefined,
    name: params.name as string | undefined,
  }),

  // DESIGN LEARNING COMMANDS
  study_frame: (params) => studyFrame({
    nodeId: params.nodeId as string,
  }),

  audit_components: (params) => auditComponents({
    pageId: params.pageId as string | undefined,
    includeInstances: params.includeInstances as boolean | undefined,
  }),

  get_text_constraints: (params) => getTextConstraints({
    nodeId: params.nodeId as string | undefined,
  }),

  prepare_to_design: (params) => prepareToDesign({
    referenceFrameId: params.referenceFrameId as string | undefined,
    pageId: params.pageId as string | undefined,
  }),

  // Read the brand system that already exists in this file — the input that
  // lets the product study a user's design instead of interviewing them.
  extract_brand_styles: () => extractBrandStyles(),

  get_design_rules: (params) => getDesignRules({
    targetParentId: params.targetParentId as string | undefined,
    operation: params.operation as 'create_frame' | 'create_text' | 'create_rectangle' | 'modify' | 'general' | undefined,
  }),

  // WRITE COMMANDS
  create_frame: async (params) => createFrame({
    name: params.name as string,
    parentId: params.parentId as string | undefined,
    x: params.x as number | undefined,
    y: params.y as number | undefined,
    width: params.width as number,
    height: params.height as number,
    fillColor: params.fillColor as { r: number; g: number; b: number } | undefined,
  }),

  create_text: async (params) => createText({
    content: params.content as string,
    parentId: params.parentId as string,
    x: params.x as number | undefined,
    y: params.y as number | undefined,
    fontSize: params.fontSize as number | undefined,
    fontFamily: params.fontFamily as string | undefined,
    fontStyle: params.fontStyle as string | undefined,
    fontWeight: params.fontWeight as string | undefined,
    width: params.width as number | undefined,
    textAutoResize: params.textAutoResize as 'WIDTH_AND_HEIGHT' | 'HEIGHT' | 'NONE' | 'TRUNCATE' | undefined,
    fillColor: params.fillColor as { r: number; g: number; b: number } | undefined,
  }),

  create_rectangle: (params) => createRectangle({
    parentId: params.parentId as string,
    x: params.x as number | undefined,
    y: params.y as number | undefined,
    width: params.width as number,
    height: params.height as number,
    cornerRadius: params.cornerRadius as number | undefined,
    fillColor: params.fillColor as { r: number; g: number; b: number } | undefined,
    copyFillsFrom: params.copyFillsFrom as string | undefined,
  }),

  duplicate_node: (params) => duplicateNode({
    nodeId: params.nodeId as string,
    newName: params.newName as string | undefined,
    offsetX: params.offsetX as number | undefined,
    offsetY: params.offsetY as number | undefined,
    targetParentId: params.targetParentId as string | undefined,
  }),

  move_node: (params) => moveNode({
    nodeId: params.nodeId as string,
    targetParentId: params.targetParentId as string,
    x: params.x as number | undefined,
    y: params.y as number | undefined,
  }),

  modify_node: (params) => modifyNode({
    nodeId: params.nodeId as string,
    properties: params.properties as Record<string, unknown>,
  }),

  resize_node: (params) => resizeNode({
    nodeId: params.nodeId as string,
    width: params.width as number | undefined,
    height: params.height as number | undefined,
  }),

  update_text: async (params) => updateText({
    nodeId: params.nodeId as string,
    content: params.content as string | undefined,
    fontSize: params.fontSize as number | undefined,
    fontFamily: params.fontFamily as string | undefined,
    fontStyle: params.fontStyle as string | undefined,
    fontWeight: params.fontWeight as string | undefined,
    width: params.width as number | undefined,
    textAutoResize: params.textAutoResize as 'WIDTH_AND_HEIGHT' | 'HEIGHT' | 'NONE' | 'TRUNCATE' | undefined,
    fillColor: params.fillColor as { r: number; g: number; b: number } | undefined,
    preserveSingleLine: params.preserveSingleLine as boolean | undefined,
  }),

  delete_node: (params) => deleteNode({
    nodeId: params.nodeId as string,
  }),

  group_nodes: (params) => groupNodes({
    nodeIds: params.nodeIds as string[],
    groupName: params.groupName as string | undefined,
  }),

  // SCHEMA-AWARE COMMANDS
  create_screen_from_state: async (params) => createScreenFromState({
    stateName: params.stateName as string,
    screenType: params.screenType as string | undefined,
    baseFrameId: params.baseFrameId as string | undefined,
    position: params.position as { x?: number; y?: number } | undefined,
    stateContent: params.stateContent as {
      hero?: string;
      subtext?: string;
      tone?: string;
    } | undefined,
  }),

  // Deterministic layout tools — math in code, no screenshot eyeballing.
  anchor_below: (params) => anchorBelow({
    nodeId: params.nodeId as string,
    anchorId: params.anchorId as string,
    gap: params.gap as number | undefined,
    matchX: params.matchX as boolean | undefined,
  }),
  center_in_parent: (params) => centerInParent({
    nodeId: params.nodeId as string,
    axis: params.axis as 'horizontal' | 'vertical' | 'both' | undefined,
    containerId: params.containerId as string | undefined,
  }),
  center_on_sibling: (params) => centerOnSibling({
    nodeId: params.nodeId as string,
    siblingId: params.siblingId as string,
    axis: params.axis as 'horizontal' | 'vertical' | 'both' | undefined,
  }),
  make_hug_pill_button: (params) => makeHugPillButton({
    nodeId: params.nodeId as string,
    paddingX: params.paddingX as number | undefined,
    height: params.height as number | undefined,
    cornerRadius: params.cornerRadius as number | undefined,
  }),
  verify_layout: (params) => verifyLayout({
    assertions: params.assertions as Array<Record<string, unknown>>,
  }),

  validate_against_schema: (params) => validateAgainstSchema({
    schemaSection: params.schemaSection as string | undefined,
    expectedStates: params.expectedStates as string[] | undefined,
  }),

  // UTILITY COMMANDS
  zoom_to_node: async (params) => {
    // getNodeByIdAsync (not the sync getNodeById) is required for nodes on
    // pages that aren't currently loaded in dynamic-page documents.
    const node = await figma.getNodeByIdAsync(params.nodeId as string);
    if (node && 'x' in node) {
      figma.viewport.scrollAndZoomIntoView([node as SceneNode]);
      return { success: true, nodeId: params.nodeId };
    }
    throw new Error(`Node not found: ${params.nodeId}`);
  },

  select_nodes: async (params) => {
    const nodeIds = params.nodeIds as string[];
    const nodes: SceneNode[] = [];

    for (const id of nodeIds) {
      const node = await figma.getNodeByIdAsync(id);
      if (node && 'x' in node) {
        nodes.push(node as SceneNode);
      }
    }

    figma.currentPage.selection = nodes;
    return { selected: nodes.length, nodeIds: nodes.map(n => n.id) };
  },

  get_current_page: () => ({
    id: figma.currentPage.id,
    name: figma.currentPage.name,
    childCount: figma.currentPage.children.length,
  }),

  set_current_page: async (params) => {
    const page = figma.root.children.find(p => p.id === params.pageId || p.name === params.pageName);
    if (page) {
      // setCurrentPageAsync (not the sync figma.currentPage assignment) is
      // required in dynamic-page documents.
      await figma.setCurrentPageAsync(page);
      return { success: true, pageId: page.id, pageName: page.name };
    }
    throw new Error(`Page not found: ${params.pageId || params.pageName}`);
  },

  // ──────────────────────────────────────────────────────────────────────
  // MCP "swiss army" commands — these match what the hosted MCP server's
  // figma_execute / figma_screenshot / figma_status / figma_navigate tools
  // send over the wire. Without these, the hosted MCP can call the plugin
  // but the plugin rejects the message as "Unknown command".
  // ──────────────────────────────────────────────────────────────────────

  // figma_execute: run arbitrary JS in the Figma plugin context with `figma` global.
  // Code is wrapped in an async IIFE so callers can use `await` and `return`.
  //
  // After the agent's code runs, we ALWAYS run a structural lint pass over
  // whatever page ended up current and attach findings as `_lint` on the
  // result — unconditionally, not something the agent has to remember to
  // ask for. This is the mechanical backstop for defects that prose rules
  // (ICON BOOTSTRAP, REFERENCE-MATCH MODE) documented but didn't prevent:
  // hand-drawn icons/iOS chrome, buttons that silently collapse because a
  // resize() call didn't match the auto-layout sizing mode, avatar
  // placeholders where the reference shows a real photo, and two buttons
  // accidentally wrapped into what reads as one toggle track.
  execute: async (params) => {
    const code = params.code as string;
    if (typeof code !== 'string' || !code.trim()) {
      throw new Error('execute requires a non-empty `code` string');
    }
    // Snapshot BEFORE running the code so the reference-capture check below
    // can tell which top-level nodes are newly created by THIS call.
    const beforePage = figma.currentPage;
    const beforeIds = new Set(beforePage.children.map((n) => n.id));

    let result: unknown;
    try {
      // `figma` is frozen/sealed by Figma's plugin sandbox — assigning
      // figma.flaude = ... throws "object is not extensible". Expose the
      // blessed helpers (icon/statusBar/homeIndicator/keyboard) as their own
      // top-level `flaude` parameter instead, so agent code calls
      // `flaude.icon(...)` rather than `figma.flaude.icon(...)`.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const fn = new Function('figma', 'flaude', `return (async () => { ${code} })()`);
      result = await fn(figma, flaudeHelpers);
    } catch (err) {
      // If flaude.* recorded a failed lookup on the way to this uncaught
      // throw, drain (don't leave it queued) — the raw error message below
      // already surfaces it maximally directly; leaving it queued would
      // misattribute it to whatever the NEXT successful call happens to be.
      drainFailedIconLookups();
      throw new Error(`execute failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Failed flaude.icon() lookups are drained (and reported) UNCONDITIONALLY
    // — even if the agent's own code wrapped the call in try/catch and kept
    // going. This is deliberately NOT gated behind isPlainObject/lint.length:
    // an icon that silently failed to place is a real defect that already
    // happened, not an advisory heuristic, and must survive regardless of
    // what shape the call happens to return.
    const failedIconLookups = drainFailedIconLookups();

    // Only merge lint findings into plain-object results (e.g. `return { id }`)
    // so array/string/number returns from read-only inspection calls keep their
    // exact original shape — `_lint` is purely additive, never a restructuring.
    const isPlainObject =
      result !== null && typeof result === 'object' && !Array.isArray(result);

    if (isPlainObject) {
      try {
        const page = figma.currentPage;
        const pageHasRefFrames = page.children.some((n) => n.name.startsWith('REF /'));
        const lint: unknown[] = runStructuralLint(page, pageHasRefFrames);

        // Which nodes did THIS call create? Defects are almost always reported
        // on a child (a loose vector inside a new frame) rather than on the new
        // top-level node itself, so the whole subtree counts as touched.
        const touchedIds = new Set<string>();
        if (page.id === beforePage.id) {
          for (const child of page.children) {
            if (beforeIds.has(child.id)) continue;
            const stack: BaseNode[] = [child];
            while (stack.length > 0) {
              const n = stack.pop()!;
              touchedIds.add(n.id);
              if ('children' in n) for (const c of n.children) stack.push(c);
            }
          }
        }
        if (page.id === beforePage.id) {
          lint.push(...checkReferenceCaptured(page, beforeIds));
        }
        for (const failure of failedIconLookups) {
          lint.push({ rule: 'swallowed-icon-lookup-failure', ...failure });
        }
        lint.push(...checkPixelDiffMissing(page));
        lint.push(...checkReviewMissing(page));
        lint.push(...checkBuiltFromMemory(page));
        lint.push(...checkFidelityBar(page));
        lint.push(...checkIosFont(page));
        if (lint.length > 0) {
          // Persist to the durable error ledger (fire-and-forget) so recurring
          // defects can later be analyzed and turned into new checks — the
          // data layer of the auto-improvement loop. Never awaited: telemetry
          // must not slow or fail a design call.
          recordFindings(lint as Array<Record<string, unknown>>, page.name);
          // Compact only what goes over the wire. The ledger above deliberately
          // receives the FULL per-node findings, because the flywheel counts
          // instances to decide which defects deserve a new rule — compacting
          // first would corrupt those counts.
          //
          // Two stages: tier by what this call created (pre-existing defects
          // become counts, never disappear), then fold each surviving rule's
          // repeated advice into one copy.
          const tiered = tierFindings(lint as Array<Record<string, unknown>>, touchedIds);
          const payload: Record<string, unknown> = { ...(result as Record<string, unknown>) };
          // Omit `_lint` entirely when this call introduced nothing, rather than
          // returning an empty array — an empty key still reads as a signal.
          if (tiered.findings.length > 0) {
            payload._lint = compactFindings(tiered.findings);
          }
          if (tiered.preExisting) payload._lintPreExisting = tiered.preExisting;
          return payload;
        }
      } catch {
        // Lint is advisory only — never let a lint failure mask the real result.
      }
    }

    return result === undefined ? null : result;
  },

  // figma_screenshot: export a node (or current selection) as a base64 PNG.
  screenshot: async (params) => {
    const scale = (params.scale as number) || 1;
    let node: SceneNode | null = null;
    if (params.nodeId) {
      // getNodeByIdAsync (not the sync getNodeById) is required for nodes on
      // pages that aren't currently loaded in dynamic-page documents.
      const found = await figma.getNodeByIdAsync(params.nodeId as string);
      if (found && 'exportAsync' in found) node = found as SceneNode;
    } else {
      const sel = figma.currentPage.selection[0];
      if (sel) node = sel;
    }
    if (!node) {
      throw new Error('No node to screenshot: pass nodeId or select a node in Figma');
    }
    recordScreenshot(node);
    // Set only by compare_to_reference (never by a plain figma_screenshot
    // call) — records that a real pixel diff happened for this (ref, built)
    // pair, so checkPixelDiffMissing can tell "looked at it" apart from
    // "actually diffed it".
    if (typeof params.comparePairKey === 'string') {
      recordComparisonMarker(params.comparePairKey);
    }
    const bytes = await node.exportAsync({
      format: 'PNG',
      constraint: { type: 'SCALE', value: scale },
    });
    // Convert Uint8Array → base64
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    const imageBase64 = btoa(binary);
    return {
      imageBase64,
      nodeId: node.id,
      nodeName: node.name,
      width: 'width' in node ? node.width : null,
      height: 'height' in node ? node.height : null,
    };
  },

  // figma_status: report current page, selection, document info.
  get_status: () => {
    const sel = figma.currentPage.selection;
    return {
      connected: true,
      fileName: figma.root.name,
      currentPage: {
        id: figma.currentPage.id,
        name: figma.currentPage.name,
        childCount: figma.currentPage.children.length,
      },
      selection: sel.map((n) => ({
        id: n.id,
        name: n.name,
        type: n.type,
        ...(('width' in n) ? { width: n.width, height: n.height } : {}),
      })),
      pages: figma.root.children.map((p) => ({ id: p.id, name: p.name })),
    };
  },

  // seed_ios_kit: idempotently create the bundled iOS status bar / home
  // indicator / keyboard master components on "_Flaude iOS Kit", returning
  // their component IDs so callers instance directly instead of re-searching.
  seed_ios_kit: async () => seedIosKit(),

  // figma_navigate: scroll/zoom viewport to a node, and/or switch page.
  navigate: async (params) => {
    const { nodeId, pageId, pageName } = params as {
      nodeId?: string;
      pageId?: string;
      pageName?: string;
    };

    if (pageId || pageName) {
      const page = figma.root.children.find(
        (p) => p.id === pageId || p.name === pageName
      );
      if (!page) throw new Error(`Page not found: ${pageId || pageName}`);
      // setCurrentPageAsync (not the sync figma.currentPage assignment) is
      // required in dynamic-page documents.
      await figma.setCurrentPageAsync(page);
    }

    if (nodeId) {
      // getNodeByIdAsync (not the sync getNodeById) is required for nodes on
      // pages that aren't currently loaded in dynamic-page documents.
      const node = await figma.getNodeByIdAsync(nodeId);
      if (!node) throw new Error(`Node not found: ${nodeId}`);
      if ('x' in node) {
        figma.viewport.scrollAndZoomIntoView([node as SceneNode]);
      }
    }

    return {
      success: true,
      currentPageId: figma.currentPage.id,
      currentPageName: figma.currentPage.name,
    };
  },

  // review_screen: the per-screen quality gate. Runs the deterministic
  // structural lint scoped to ONE built node (not the whole page), returns a
  // pass/fail verdict + the exact list of what's wrong, and records every
  // finding to the durable error ledger. This is the "compare and tell me
  // what to fix, don't call it done until it's clean" gate — the front half of
  // the auto-improvement loop. (Deterministic/structural only; the vision
  // judgment layer — "the gear should be a bell" — is a separate phase.)
  // build_flow_scan: gather everything the server-side build_flow orchestrator
  // needs to decide the next action, in ONE call — the REF/built pairings on
  // the current page, each pair's recorded pixel-diff verdict, and the
  // structural lint scoped to each built node. The orchestrator (Pro) turns
  // this into a binding "work on screen X next / you're complete" state, so
  // "iterate until it matches" is enforced by code, not agent willpower.
  build_flow_scan: async () => {
    const page = figma.currentPage;
    const pageHasRefFrames = page.children.some((n) => n.name.startsWith('REF /'));
    // Normalize a screen name so "REF / 1 Discovery" pairs with
    // "Tinder / Discovery": drop a leading step number/ordering prefix
    // ("1 ", "01. ", "2) ") and lowercase, so REF ordering hints don't break
    // pairing with the built frame.
    const norm = (s: string) => s.replace(/^\s*\d+[.)]?\s+/, '').trim().toLowerCase();
    const refs = new Map<string, { id: string; display: string }>();
    for (const c of page.children) {
      if (c.name.startsWith('REF /')) {
        const display = c.name.slice('REF /'.length).trim();
        refs.set(norm(display), { id: c.id, display });
      }
    }
    const builtByScreen = new Map<string, SceneNode>();
    for (const c of page.children) {
      if (c.name.startsWith('REF /')) continue;
      const sep = c.name.indexOf(' / ');
      if (sep === -1) continue;
      builtByScreen.set(norm(c.name.slice(sep + 3)), c as SceneNode);
    }
    // A build carrying a LARGE irreproducible-art region (a justified
    // flaude.crop of brand illustration/poster/ai-art, or a big sourced
    // flaude.image photo) has an inherent pixel-diff FLOOR in that region:
    // cropped art resampled into a differently-sized node, or a different real
    // photo, can never reach the <8% bar however faithful the rebuild. Such a
    // screen must be judged by the reviewer, not the literal pixel bar — the
    // same reason name-detected photo screens are review-gated, but detected
    // from the BUILD so it also catches art the screen NAME doesn't advertise
    // (e.g. a "Home" dashboard with a full-width brand banner). Threshold: the
    // art covers >8% of the frame area.
    const hasLargeIrreproducibleArt = (node: SceneNode): boolean => {
      if (!('findAll' in node) || !('width' in node)) return false;
      const frameArea = node.width * node.height;
      if (frameArea <= 0) return false;
      const candidates: SceneNode[] = [node, ...(node as FrameNode).findAll(() => true)];
      for (const n of candidates) {
        if (!('getPluginData' in n) || !('width' in n)) continue;
        const isJustifiedCrop =
          n.getPluginData('flaude:refCrop') === 'true' &&
          !!n.getPluginData('flaude:refCropReason') &&
          n.getPluginData('flaude:refCropReason') !== 'UNJUSTIFIED';
        const isRealPhoto = n.getPluginData('flaude:realImage') === 'true';
        if ((isJustifiedCrop || isRealPhoto) && (n.width * n.height) / frameArea > 0.08) {
          return true;
        }
      }
      return false;
    };
    const pairs = [];
    for (const [key, ref] of refs) {
      const screenName = ref.display;
      const built = builtByScreen.get(key) ?? null;
      const verdict = built ? getPairVerdict(`${ref.id}::${built.id}`, built as SceneNode) : null;
      const reviewed = built ? isPairReviewed(`${ref.id}::${built.id}`, built as SceneNode) : false;
      const photoDense = built ? hasLargeIrreproducibleArt(built) : false;
      const lint = built ? runStructuralLint(built, pageHasRefFrames) : [];
      pairs.push({
        screenName,
        refNodeId: ref.id,
        builtNodeId: built ? built.id : null,
        diff: verdict ? { mismatch: verdict.mismatch, pass: verdict.pass } : null,
        // Durable per-pair mismatch history (stamped on the built frame), so
        // build_flow's honest-floor detection survives plugin reloads AND
        // server restarts — the document is the source of truth.
        diffHistory: verdict?.history ?? null,
        reviewed,
        photoDense,
        // Compacted for the same reason as the execute path: build_flow reports
        // every pair on the page at once, so repeating each rule's advice per
        // node multiplied the payload by the number of screens in the flow.
        lint: compactFindings(lint as unknown as Array<Record<string, unknown>>),
        // The TRUE finding count. Compaction turns N findings into fewer
        // groups, so consumers must not infer the count from lint.length —
        // build_flow reports it to the agent as "(N findings)".
        lintTotal: lint.length,
      });
    }
    return { pairs };
  },

  review_screen: async (params) => {
    const nodeId = params.nodeId as string | undefined;
    if (!nodeId) throw new Error('review_screen requires a `nodeId` (the built screen to review)');
    const node = await figma.getNodeByIdAsync(nodeId);
    if (!node) throw new Error(`Node not found: ${nodeId}`);
    const page = figma.currentPage;
    // Figma's dynamic-page API refuses `page.children` on a page that has not
    // been loaded, and the node we were handed may live on a page the user
    // never visited in this session. Without this the gate dies with a raw
    // "Cannot access property `children`" from deep inside the API — on a
    // brand-new file, i.e. exactly the first thing a new user does.
    await page.loadAsync();
    const pageHasRefFrames = page.children.some((n) => n.name.startsWith('REF /'));
    const findings = runStructuralLint(node, pageHasRefFrames);
    if (findings.length > 0) {
      recordFindings(findings as unknown as Array<Record<string, unknown>>, page.name);
    }
    return {
      nodeId,
      nodeName: 'name' in node ? (node as SceneNode).name : nodeId,
      pass: findings.length === 0,
      verdict:
        findings.length === 0
          ? 'PASS — no structural defects found. (Structural only; still verify concept/copy against the reference image and run compare_to_reference for pixel drift.)'
          : `NOT DONE — ${findings.length} defect${findings.length === 1 ? '' : 's'} must be fixed before this screen is finished.`,
      // `pass` and the verdict count above deliberately use the FULL findings,
      // so the defect count a caller sees is unchanged; only the transmitted
      // text is folded.
      findings: compactFindings(findings as unknown as Array<Record<string, unknown>>),
    };
  },

  // defect_report: read the durable error ledger back as an aggregate summary
  // — which defect classes recur, how persistently, across how many sessions.
  // This is the raw material the (later) analysis layer consumes to propose
  // new deterministic checks; also directly useful to a human auditing where
  // the agent keeps slipping.
  defect_report: async () => summarizeLedger(),

  // record_defect: the flywheel's INTAKE. Lets a human or a vision reviewer
  // log a NOVEL defect (one no deterministic rule caught) into the same
  // durable ledger, so recurring ones accumulate evidence toward a new rule.
  record_defect: async (params) => {
    const ruleClass = params.ruleClass as string | undefined;
    if (!ruleClass) throw new Error('record_defect requires a `ruleClass` (short defect-class slug)');
    return recordDefect({
      ruleClass,
      message: (params.message as string) ?? '',
      nodeId: params.nodeId as string | undefined,
      nodeName: params.nodeName as string | undefined,
      page: params.page as string | undefined,
      source: params.source === 'vision' ? 'vision' : 'manual',
    });
  },

  // propose_prevention: the flywheel's ANALYZER. Reads the ledger and returns
  // ranked, structured proposals for recurring defect classes that have NO
  // mechanical rule yet — each a candidate new lint rule. Proposes only;
  // installing a rule stays human-gated.
  propose_prevention: async (params) => {
    const minObservations = typeof params.minObservations === 'number' ? params.minObservations : 3;
    const minSessions = typeof params.minSessions === 'number' ? params.minSessions : 1;
    return proposePrevention(minObservations, minSessions);
  },

  // record_reviewer_miss: the SELF-SHARPENING intake. When the visual reviewer
  // signed off on a screen that was actually wrong on one of its 6 principles
  // (a human or a later check caught it), log the miss tagged by principle.
  record_reviewer_miss: async (params) => {
    const principle = params.principle as string | undefined;
    if (!principle) throw new Error('record_reviewer_miss requires a `principle` (one of the 6 review principles)');
    return recordReviewerMiss({
      principle,
      message: (params.message as string) ?? '',
      page: params.page as string | undefined,
      source: params.source === 'auto' ? 'auto' : 'manual',
    });
  },

  // get_reviewer_sharpening: called BEFORE each review. Returns a "look twice
  // at these principles" preamble built from the reviewer's own recorded miss
  // history, so its attention re-weights toward its real weak spots with no
  // human edit — the mechanical close of the self-sharpening loop.
  get_reviewer_sharpening: async () => getReviewerSharpening(),
};

// Plugin-data keys the DSL applier writes on the screen frame. Re-declared here
// (dsl-apply keeps them private) so insert_screen can read back the created
// frame + its DSL-id -> node-id map WITHOUT modifying dsl-apply.
const PD_SCREEN_ID = 'flaude:screenId';
const PD_NODE_MAP = 'flaude:nodeMap';

/** Result of an insert_screen run. */
interface InsertScreenResult {
  ok: boolean;
  screenId: string;
  /** Figma node id of the inserted screen frame, if it was created. */
  nodeId: string | null;
  /** Every created/updated figma node id (screen frame + descendants). */
  nodeIds: string[];
  /** How many batches were applied. */
  batches: number;
  /** Ops successfully applied across all batches. */
  applied: number;
  /** Op-level failures, surfaced (never silently dropped). */
  errors: { batchIndex: number; opIndex: number; id: string; message: string }[];
}

/**
 * Rebuild a screen from a DSL doc locally (the copy -> insert path). Mirrors the
 * server's build drive but runs entirely in-plugin: full plan (prev=null),
 * chunk, then apply every batch through applyBuildBatch. Selects + zooms to the
 * inserted frame so the user sees the real editable layers appear.
 */
async function insertScreen(rawDoc: unknown): Promise<InsertScreenResult> {
  const doc = rawDoc as { screen?: { id?: unknown } } | null;
  const screenId =
    doc && doc.screen && typeof doc.screen.id === 'string'
      ? doc.screen.id
      : null;
  if (!doc || !doc.screen || !screenId) {
    throw new Error(
      'insert_screen: `doc` must be a screen DSL doc with a `screen.id` (got ' +
        (doc ? 'a doc without screen.id' : 'nothing') +
        ')'
    );
  }

  const buildId = `insert-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ops = planBuild(null, doc);
  const batches = chunkOps(ops, buildId, screenId);

  const errors: InsertScreenResult['errors'] = [];
  let applied = 0;
  for (const batch of batches) {
    const ack = await applyBuildBatch(batch);
    applied += ack.applied;
    for (const e of ack.errors) {
      errors.push({
        batchIndex: batch.batchIndex,
        opIndex: e.opIndex,
        id: e.id,
        message: e.message,
      });
    }
  }

  // Read back the frame the applier created (it tags the frame with screenId)
  // and the DSL-id -> node-id map it stored on the final batch.
  const frame = figma.currentPage.findOne(
    (n) => n.type === 'FRAME' && n.getPluginData(PD_SCREEN_ID) === screenId
  ) as FrameNode | null;

  let nodeIds: string[] = [];
  if (frame) {
    try {
      const map = JSON.parse(frame.getPluginData(PD_NODE_MAP) || '{}') as Record<
        string,
        string
      >;
      nodeIds = Object.values(map);
    } catch {
      nodeIds = [frame.id];
    }
    if (!nodeIds.includes(frame.id)) nodeIds.push(frame.id);
    figma.currentPage.selection = [frame];
    figma.viewport.scrollAndZoomIntoView([frame]);
  }

  return {
    ok: errors.length === 0 && !!frame,
    screenId,
    nodeId: frame ? frame.id : null,
    nodeIds,
    batches: batches.length,
    applied,
    errors,
  };
}

/**
 * Execute an MCP command
 */
export async function executeMCPCommand(
  command: string,
  params: Record<string, unknown>
): Promise<unknown> {
  const handler = COMMAND_HANDLERS[command];

  if (!handler) {
    throw new Error(`Unknown MCP command: ${command}. Available commands: ${Object.keys(COMMAND_HANDLERS).join(', ')}`);
  }

  return handler(params);
}

/**
 * Get list of available commands (for documentation)
 */
export function getAvailableCommands(): string[] {
  return Object.keys(COMMAND_HANDLERS);
}
