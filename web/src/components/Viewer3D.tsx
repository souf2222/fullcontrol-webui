import { useEffect, useRef, useState } from "react";
import { AxesHelper, Box3, Box3Helper, BufferAttribute, BufferGeometry, Color, DoubleSide, GridHelper, Group, LatheGeometry, Line, LineBasicMaterial, LineLoop, Material, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene, Vector2, Vector3, WebGLRenderer } from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { PreviewPayload } from "../types";
import { decimatePath } from "../lib/decimate";
import { rampColor } from "../lib/colors";
import { sectionPoints } from "../lib/geometry/pipeline";
import type { MorphDesign } from "../lib/geometry/pipeline";

export interface ViewportToggles {
  showTravel: boolean;
  colorByHeight: boolean;
  showGrid: boolean;
  showBox: boolean;
  showSections: boolean;
  showSilhouette: boolean;
  showAxes: boolean;
  autoRotate: boolean;
}

interface Viewer3DProps {
  payload: PreviewPayload | null;
  toggles: ViewportToggles;
  resetNonce: number;
  design?: MorphDesign | null;
  scrubberU?: number;
}

/** Rendered points per path stay below this; decimation is stride-only. */
const RENDER_POINT_TARGET = 30000;

const EXTRUDING_COLOR = new Color(0x22d3ee);
const TRAVEL_COLOR = new Color(0x64748b);
const BG_COLOR = 0x0b1220;
const GHOST_COLOR = 0xfbbf24;
const SECTION_COLOR = 0x22d3ee;

function clearGroup(group: Group) {
  for (const child of [...group.children]) {
    group.remove(child);
    const line = child as Line;
    if (line.geometry) line.geometry.dispose();
    const material = line.material as Material | Material[];
    if (Array.isArray(material)) material.forEach((m) => m.dispose());
    else if (material) material.dispose();
  }
}

function disposeBox(helper: Box3Helper | null) {
  if (!helper) return;
  helper.parent?.remove(helper);
  (helper.geometry as BufferGeometry | undefined)?.dispose?.();
  const material = helper.material as Material | undefined;
  material?.dispose?.();
}

export default function Viewer3D({ payload, toggles, resetNonce, design = null, scrubberU = 0.5 }: Viewer3DProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [webglError, setWebglError] = useState<string | null>(null);
  const rendererRef = useRef<WebGLRenderer | null>(null);
  const sceneRef = useRef<Scene | null>(null);
  const cameraRef = useRef<PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const gridRef = useRef<GridHelper | null>(null);
  const boxRef = useRef<Box3Helper | null>(null);
  const pathsGroupRef = useRef<Group | null>(null);
  const ringsGroupRef = useRef<Group | null>(null);
  const sectionGroupRef = useRef<Group | null>(null);
  const silhouetteRef = useRef<Mesh | null>(null);
  const axesRef = useRef<AxesHelper | null>(null);
  const frameBoxRef = useRef<Box3 | null>(null);
  const prevSizeRef = useRef<Vector3 | null>(null);
  // Render-on-demand: the RAF loop only renders when something changed
  // (controls change, payload/rings/toggles/resize/reset) or auto-rotate is
  // on — an idle viewer costs ~zero CPU/GPU instead of a constant 60fps loop.
  // Starts false on purpose: the content effects below all mark dirty in the
  // same commit that flips `mounted`, before the first RAF frame runs, so the
  // first mount renders the full scene exactly once. Rendering an empty
  // grid-only frame first would compile the line programs and rasterize the
  // grid twice (a second long task for zero visual change).
  const needsRenderRef = useRef(false);
  const markDirty = () => {
    needsRenderRef.current = true;
  };

  const [mounted, setMounted] = useState(false);

  // --- one-time scene setup ---
  // The viewer's WebGL setup and first geometry build are ~250ms of
  // synchronous main-thread work. Deferring them by two frames lets the
  // badge, stats and panel paint first — the 3D view still mounts and
  // renders normally, just after the first paint.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;
    let cleanup: (() => void) | null = null;

    const mount = () => {
    if (cancelled) return;

    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({ antialias: true });
    } catch (e) {
      // WebGL unavailable (restricted/headless/VM): degrade gracefully — the
      // editor and stats must still render.
      setWebglError(e instanceof Error ? e.message : String(e));
      setMounted(true); // let the other effects run (they no-op on null refs)
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    // three.js defaults checkShaderErrors to true, which forces a synchronous
    // getProgramInfoLog/getShaderInfoLog round-trip on first use of every
    // program — a measurable stall on the first render (measured ~15-30ms per
    // program in profiles). The three.js docs recommend disabling it in
    // production; shader output is identical, only console error reporting is
    // skipped.
    renderer.debug.checkShaderErrors = false;
    renderer.setSize(container.clientWidth, container.clientHeight);
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const scene = new Scene();
    scene.background = new Color(BG_COLOR);
    sceneRef.current = scene;

    const camera = new PerspectiveCamera(
      50,
      container.clientWidth / Math.max(container.clientHeight, 1),
      0.5,
      10000,
    );
    camera.position.set(220, 160, 220);
    cameraRef.current = camera;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 5;
    controls.maxDistance = 3000;
    controls.target.set(0, 40, 0);
    // OrbitControls initializes its internal _lastPosition/_lastTargetPosition
    // trackers as empty vectors, so the first update() always reports the
    // camera as "moved" and dispatches a change event. Run one update now —
    // before the change listener is attached below — to sync the trackers, so
    // the first RAF frame doesn't render a spurious empty scene.
    controls.update();
    controlsRef.current = controls;

    const grid = new GridHelper(200, 20, 0x334155, 0x1e293b);
    scene.add(grid);
    gridRef.current = grid;

    const pathsGroup = new Group();
    scene.add(pathsGroup);
    pathsGroupRef.current = pathsGroup;

    const ringsGroup = new Group();
    scene.add(ringsGroup);
    ringsGroupRef.current = ringsGroup;

    const sectionGroup = new Group();
    scene.add(sectionGroup);
    sectionGroupRef.current = sectionGroup;

    // Silhouette envelope: translucent lathe surface built from the design
    // profile (radiusMm, heightFraction) — shows the intended outer envelope.
    const silhouette = new Mesh(
      new BufferGeometry(),
      new MeshBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.13,
        side: DoubleSide,
        depthWrite: false,
      }),
    );
    silhouette.visible = false;
    scene.add(silhouette);
    silhouetteRef.current = silhouette;

    const axes = new AxesHelper(50);
    axes.visible = false;
    scene.add(axes);
    axesRef.current = axes;

    // ResizeObserver always delivers an initial callback when observe() is
    // called, even though the size was just set above. Track the size and skip
    // the no-op callback — it otherwise queues a redundant second render right
    // after the first content render (a second long task for zero visual
    // change). Real resizes still render as before.
    let lastW = container.clientWidth;
    let lastH = container.clientHeight;
    const observer = new ResizeObserver(() => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w === 0 || h === 0) return;
      if (w === lastW && h === lastH) return;
      lastW = w;
      lastH = h;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      markDirty();
    });
    observer.observe(container);

    // Re-render whenever the camera moves (damping/rotation/auto-rotate).
    const onControlsChange = () => markDirty();
    controls.addEventListener("change", onControlsChange);

    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      // Advance damping/auto-rotate every frame — controls.update() is cheap
      // (a few float ops) and advances the camera with no new pointer events.
      // When idle it moves nothing and the loop costs ~nothing. The change
      // listener sets needsRenderRef when the camera actually moves, which is
      // what makes the post-drag damping settle instead of freezing.
      controls.update();
      const autoRotate = controls.autoRotate === true;
      if (!autoRotate && !needsRenderRef.current) return;
      renderer.render(scene, camera);
      needsRenderRef.current = false;
      // Benchmark instrumentation: let the benchmark count real viewer
      // renders instead of inferring them from rAF cadence (which is flat
      // at 60fps even when the viewer renders nothing). No behavior change.
      if (typeof window !== "undefined") {
        const w = window as unknown as { __viewerRenders?: number };
        w.__viewerRenders = (w.__viewerRenders ?? 0) + 1;
      }
    };
    loop();

    cleanup = () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      controls.removeEventListener("change", onControlsChange);
      controls.dispose();
      clearGroup(pathsGroup);
      clearGroup(ringsGroup);
      clearGroup(sectionGroupRef.current ?? ringsGroup);
      silhouetteRef.current?.geometry.dispose();
      (silhouetteRef.current?.material as Material | undefined)?.dispose();
      if (axesRef.current) {
        axesRef.current.geometry.dispose();
        (axesRef.current.material as Material | undefined)?.dispose();
      }
      disposeBox(boxRef.current);
      grid.geometry.dispose();
      (grid.material as Material).dispose();
      renderer.dispose();
      if (renderer.domElement.parentElement === container) {
        container.removeChild(renderer.domElement);
      }
      rendererRef.current = null;
      sceneRef.current = null;
      cameraRef.current = null;
      controlsRef.current = null;
      gridRef.current = null;
      pathsGroupRef.current = null;
      ringsGroupRef.current = null;
      sectionGroupRef.current = null;
      silhouetteRef.current = null;
      axesRef.current = null;
      boxRef.current = null;
      frameBoxRef.current = null;
    };
    setMounted(true);
    };
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(mount);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      cleanup?.();
    };
  }, []);

  // --- rebuild geometry when the payload changes ---
  // Skip the rebuild when the new payload carries the same geometry — e.g.
  // the server payload for a design whose draft was already rendered at full
  // resolution (the common case for small designs). The TS draft and the
  // Python server are two implementations of the same core, so compare with
  // a small tolerance rather than exact float equality.
  const prevGeometryRef = useRef<{ x: number[]; y: number[]; z: number[]; extruderOn: boolean } | null>(null);
  useEffect(() => {
    const scene = sceneRef.current;
    const pathsGroup = pathsGroupRef.current;
    if (!scene || !pathsGroup) return;

    const paths = payload?.paths ?? [];
    const path = paths.length === 1 ? paths[0] : null;
    if (path) {
      const prev = prevGeometryRef.current;
      if (prev && prev.extruderOn === path.extruderOn && prev.x.length === path.x.length && prev.x.length > 0) {
        let identical = true;
        for (let i = 0; i < path.x.length; i++) {
          if (Math.abs(prev.x[i] - path.x[i]) > 1e-3 || Math.abs(prev.y[i] - path.y[i]) > 1e-3 || Math.abs(prev.z[i] - path.z[i]) > 1e-3) {
            identical = false;
            break;
          }
        }
        if (identical) return; // same geometry — leave the scene untouched
      }
    }
    prevGeometryRef.current = path ? { x: path.x, y: path.y, z: path.z, extruderOn: path.extruderOn } : null;

    clearGroup(pathsGroup);
    disposeBox(boxRef.current);
    boxRef.current = null;

    if (!paths.length) {
      frameBoxRef.current = null;
      prevSizeRef.current = null;
      return;
    }

    const bb = payload?.boundingBox ?? null;
    let box: Box3;
    if (bb) {
      // Design coords: x/y bed plane, z height. Three.js: x right, y up, z toward viewer.
      box = new Box3(
        new Vector3(bb.x[0], bb.z[0], bb.y[0]),
        new Vector3(bb.x[1], bb.z[1], bb.y[1]),
      );
    } else {
      box = new Box3();
      for (const p of paths) {
        for (let i = 0; i < p.x.length; i += 1) {
          box.expandByPoint(new Vector3(p.x[i], p.z[i], p.y[i]));
        }
      }
    }
    if (box.isEmpty()) {
      frameBoxRef.current = null;
      return;
    }
    frameBoxRef.current = box;

    const zSpan = Math.max(bb ? bb.z[1] - bb.z[0] : box.max.y - box.min.y, 1e-6);
    const zMin = bb ? bb.z[0] : box.min.y;

    for (const path of paths) {
      const decimated = decimatePath(path.x, path.y, path.z, RENDER_POINT_TARGET);
      const n = decimated.x.length;
      if (n < 2) continue;
      const positions = new Float32Array(n * 3);
      const colors = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        // Map design (x, y, z) -> three (x, z_height, y).
        positions[i * 3] = decimated.x[i];
        positions[i * 3 + 1] = decimated.z[i];
        positions[i * 3 + 2] = decimated.y[i];
        const t = (decimated.z[i] - zMin) / zSpan;
        const [r, g, b] = rampColor(t);
        colors[i * 3] = r;
        colors[i * 3 + 1] = g;
        colors[i * 3 + 2] = b;
      }
      const geometry = new BufferGeometry();
      geometry.setAttribute("position", new BufferAttribute(positions, 3));
      geometry.setAttribute("color", new BufferAttribute(colors, 3));

      const material = new LineBasicMaterial({
        vertexColors: toggles.colorByHeight,
        color: path.extruderOn ? EXTRUDING_COLOR : TRAVEL_COLOR,
        transparent: true,
        opacity: path.extruderOn ? 0.95 : 0.3,
        depthWrite: false,
      });
      const line = new Line(geometry, material);
      line.userData.extruderOn = path.extruderOn;
      line.visible = path.extruderOn || toggles.showTravel;
      pathsGroup.add(line);
    }

    // Grid sized to the design.
    const extent = Math.max(box.max.x - box.min.x, box.max.z - box.min.z, 40);
    const gridSize = Math.ceil((extent * 1.6) / 10) * 10;
    const grid = gridRef.current;
    if (grid) {
      grid.scale.set(gridSize / 200, 1, gridSize / 200);
      grid.visible = toggles.showGrid;
    }

    // Bounding box.
    const helper = new Box3Helper(box, 0x475569);
    helper.visible = toggles.showBox;
    scene.add(helper);
    boxRef.current = helper;

    autoFitCamera();
    markDirty();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payload, mounted]);

  // --- silhouette envelope: rebuilt only when the design profile changes ---
  useEffect(() => {
    const silhouette = silhouetteRef.current;
    if (!silhouette) return;
    if (!design || !design.profile || design.profile.length < 2) {
      silhouette.geometry.dispose();
      silhouette.geometry = new BufferGeometry();
      markDirty();
      return;
    }
    const pts = design.profile
      .slice()
      .sort((a, b) => a.heightFraction - b.heightFraction)
      .map((p) => new Vector2(Math.max(p.radiusMm, 0.01), p.heightFraction * design.heightMm));
    const geo = new LatheGeometry(pts, 48);
    silhouette.geometry.dispose();
    silhouette.geometry = geo;
    markDirty();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [design, mounted]);

  // --- ghost rings: section at every keyframe height (rebuilt on design change) ---
  useEffect(() => {
    const ringsGroup = ringsGroupRef.current;
    if (!ringsGroup) return;

    clearGroup(ringsGroup);

    if (!design) {
      markDirty();
      return;
    }

    const ringPoints = (u: number, samples: number): Vector3[] | null => {
      try {
        const pts = sectionPoints(design, u, samples);
        return pts.map(([x, y, z]) => new Vector3(x, z, y));
      } catch {
        return null;
      }
    };

    // Ghost rings for each keyframe height.
    for (const kf of design.keyframes) {
      const pts = ringPoints(kf.heightFraction, 96);
      if (!pts) continue;
      const geometry = new BufferGeometry().setFromPoints(pts);
      const material = new LineBasicMaterial({ color: GHOST_COLOR, transparent: true, opacity: 0.45 });
      ringsGroup.add(new LineLoop(geometry, material));
    }
    markDirty();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [design, mounted]);

  // --- current scrubber section: rebuilt only when the height or the design moves ---
  useEffect(() => {
    const sectionGroup = sectionGroupRef.current;
    if (!sectionGroup) return;

    clearGroup(sectionGroup);

    if (!design) {
      markDirty();
      return;
    }

    try {
      const pts = sectionPoints(design, scrubberU, 128);
      const points = pts.map(([x, y, z]) => new Vector3(x, z, y));
      const geometry = new BufferGeometry().setFromPoints(points);
      const material = new LineBasicMaterial({ color: SECTION_COLOR, transparent: true, opacity: 0.95 });
      sectionGroup.add(new LineLoop(geometry, material));
    } catch {
      // section invalid at this height — nothing to draw
    }
    markDirty();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [design, scrubberU, mounted]);

  // --- toggles ---
  useEffect(() => {
    // Pre-mount commits have no scene refs yet; marking dirty here would queue
    // a grid-only first frame before the real content commit (the setup effect
    // starts the RAF loop with needsRenderRef already true). Skip until mounted.
    if (!mounted) return;
    const pathsGroup = pathsGroupRef.current;
    if (pathsGroup) {
      for (const child of pathsGroup.children) {
        const line = child as Line;
        const mat = line.material as LineBasicMaterial;
        const extruding = Boolean(line.userData.extruderOn);
        mat.vertexColors = toggles.colorByHeight;
        mat.color.set(toggles.colorByHeight ? 0xffffff : extruding ? 0x22d3ee : 0x64748b);
        mat.opacity = extruding ? 0.95 : 0.3;
        mat.needsUpdate = true;
        line.visible = extruding || toggles.showTravel;
      }
    }
    if (gridRef.current) gridRef.current.visible = toggles.showGrid;
    if (boxRef.current) boxRef.current.visible = toggles.showBox;
    if (ringsGroupRef.current) ringsGroupRef.current.visible = toggles.showSections;
    if (sectionGroupRef.current) sectionGroupRef.current.visible = toggles.showSections;
    if (silhouetteRef.current) silhouetteRef.current.visible = toggles.showSilhouette;
    if (axesRef.current) axesRef.current.visible = toggles.showAxes;
    const controls = controlsRef.current;
    if (controls) controls.autoRotate = toggles.autoRotate;
    markDirty();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toggles, mounted]);

  // --- reset ---
  useEffect(() => {
    if (resetNonce > 0) {
      prevSizeRef.current = null;
      fitCamera();
      markDirty();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetNonce]);

  function fitCamera() {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls) return;
    const box = frameBoxRef.current;
    if (!box) {
      camera.position.set(220, 160, 220);
      controls.target.set(0, 40, 0);
      controls.update();
      return;
    }
    const center = new Vector3();
    box.getCenter(center);
    const size = new Vector3();
    box.getSize(size);
    const radius = Math.max(size.x, size.y, size.z, 10) / 2;
    const distance = Math.max(radius * 3.2, 60);
    const azimuth = Math.PI * 0.25;
    const elevation = Math.PI * 0.34;
    camera.position.set(
      center.x + distance * Math.cos(elevation) * Math.sin(azimuth),
      center.y + distance * Math.sin(elevation),
      center.z + distance * Math.cos(elevation) * Math.cos(azimuth),
    );
    camera.near = Math.max(distance / 200, 0.5);
    camera.far = distance * 30;
    camera.updateProjectionMatrix();
    controls.target.copy(center);
    controls.update();
    prevSizeRef.current = size;
  }

  // Auto-fit only when the design's bounding box actually changed
  // significantly — editing a parameter must not yank the camera away.
  function autoFitCamera() {
    const box = frameBoxRef.current;
    if (!box) return;
    const size = new Vector3();
    box.getSize(size);
    const prev = prevSizeRef.current;
    if (!prev) {
      fitCamera();
      return;
    }
    const ratio = Math.max(size.x, size.y, size.z) / Math.max(prev.x, prev.y, prev.z, 1e-6);
    if (ratio > 1.15 || ratio < 0.87) {
      fitCamera();
    }
  }

  if (webglError) {
    return (
      <div className="viewer-3d viewer-unavailable" aria-label="3D toolpath preview unavailable" role="status">
        <div className="viewer-unavailable-inner">
          <p className="viewer-unavailable-title">3D viewer unavailable</p>
          <p className="viewer-unavailable-detail">
            WebGL context could not be created ({webglError}). The editor, stats and
            diagnostics are still available — the toolpath renders once WebGL is available.
          </p>
        </div>
      </div>
    );
  }

  return <div ref={containerRef} className="viewer-3d" aria-label="3D toolpath preview" />;
}
