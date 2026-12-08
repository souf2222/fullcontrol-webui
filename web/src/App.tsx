import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Editor from "./components/Editor";
import ErrorBoundary from "./components/ErrorBoundary";
import PresetGallery from "./components/PresetGallery";
import type { ViewportToggles } from "./components/Viewer3D";
import Toolbar from "./components/Toolbar";
import StatsPanel from "./components/StatsPanel";
import DiagnosticsPanel from "./components/DiagnosticsPanel";
import { fetchGenerators, fetchPreset, fetchPresets, fetchPrinters, postExportGcode, postPreview } from "./api";
import { projectToDesign } from "./lib/projectDesign";
import { draftToPayload, disagreement as draftDisagreement, localDraft, statsFromDraft } from "./lib/localDraft";
import type { GeneratorInfo, PresetSummary, PreviewPayload, PrinterInfo, Project } from "./types";

// Lazy: three.js is the bulk of the bundle; keeping it out of the initial
// chunk lets React mount and the local draft apply immediately. The viewer
// pops in once the chunk loads — the container keeps the same layout.
const Viewer3D = lazy(() => import("./components/Viewer3D"));

const STORAGE_KEY = "mesh-studio:project:v1";

const DEFAULT_PROJECT: Project = {
  schemaVersion: 1,
  name: "Untitled",
  generator: { id: "ripple-mesh", version: 1 },
  shape: {
    heightMm: 60,
    profile: [
      { heightFraction: 0, radiusMm: 40 },
      { heightFraction: 1, radiusMm: 40 },
    ],
  },
  pattern: { ripplesPerTurn: 24, amplitudeMm: 0.6, phaseOffsetDeg: 0, phaseShiftPerTurnDeg: 0 },
  path: { risePerTurnMm: 0.5, startAngleDeg: 0, segmentsPerTurn: 64, segmentsPerRipple: 6 },
  extrusion: { widthMm: 0.45, heightMm: 0.2, filamentDiameterMm: 1.75, printSpeedMmS: 40, travelSpeedMmS: 120 },
  printerProfileId: null,
  notes: null,
  morphShape: null,
};

function loadInitialProject(): Project {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Project;
      if (parsed && parsed.generator && parsed.shape && parsed.path && parsed.extrusion) return parsed;
    }
  } catch {
    // fall through to the default
  }
  return DEFAULT_PROJECT;
}

function slug(name: string): string {
  const s = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  return s || "mesh-studio-design";
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export default function App() {
  const [project, setProject] = useState<Project>(loadInitialProject);
  const [generators, setGenerators] = useState<GeneratorInfo[]>([]);
  const [printers, setPrinters] = useState<PrinterInfo[]>([]);
  const [presets, setPresets] = useState<PresetSummary[]>([]);
  const [serverPreview, setServerPreview] = useState<PreviewPayload | null>(null);
  // The local draft is a pure function of the project — derive it during
  // render (never in an effect) so the badge/viewer update in the same pass
  // as the edit, without racing the lazy viewer's mount effects.
  const [serverAppliedKey, setServerAppliedKey] = useState<typeof serverDeps | null>(null);
  const [disagreementText, setDisagreementText] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [presetBusy, setPresetBusy] = useState(false);
  const [resetNonce, setResetNonce] = useState(0);
  const [scrubberU, setScrubberU] = useState(0.5);
  const [toggles, setToggles] = useState<ViewportToggles>({
    showTravel: true,
    colorByHeight: true,
    showGrid: true,
    showBox: true,
    showSections: true,
    showSilhouette: false,
    showAxes: false,
    autoRotate: false,
  });

  useEffect(() => {
    fetchGenerators().then(setGenerators).catch(() => setGenerators([]));
    fetchPrinters().then(setPrinters).catch(() => setPrinters([]));
    fetchPresets().then(setPresets).catch(() => setPresets([]));
  }, []);

  // --- debounced server reconciliation: full resolution, ~300ms after the last edit ---
  // Keyed on the geometry/extrusion-relevant fields so editing the name or
  // notes does not fire a server request.
  const serverDeps = useMemo(
    () => ({
      generatorId: project.generator.id,
      shape: project.shape,
      path: project.path,
      extrusion: project.extrusion,
      morphShape: project.morphShape,
    }),
    [project.generator.id, project.shape, project.path, project.extrusion, project.morphShape],
  );

  // --- local draft: synchronous, cheap; the viewer renders this immediately ---
  const draftDeps = useMemo(
    () => ({
      generatorId: project.generator.id,
      shape: project.shape,
      path: project.path,
      morphShape: project.morphShape,
    }),
    [project.generator.id, project.shape, project.path, project.morphShape],
  );
  const localDraftMemo = useMemo(
    () => localDraft(project),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draftDeps],
  );
  // The local draft is shown until the server preview for the same design is
  // applied. Editing the geometry re-derives it in the same render pass.
  const draft = serverAppliedKey === serverDeps ? null : localDraftMemo;

  const memoizedDraft = localDraftMemo;
  useEffect(() => {
    const key = serverDeps;
    // The draft for this request is the memoized one — it was derived from
    // the same project the request is made for. Reusing it avoids a second
    // 40k-point draft generation on the same thread that swaps the payload.
    const draft = memoizedDraft;
    const controller = new AbortController();
    let cancelled = false;
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const payload = await postPreview(project, controller.signal);
        if (cancelled) return;
        setServerPreview(payload);
        setDisagreementText(null);
        if (draft) {
          const disagreement = draftDisagreement(draft, payload);
          if (disagreement) setDisagreementText(disagreement);
        }
        // The server payload replaces the local draft.
        setServerAppliedKey(key);
        setError(null);
      } catch (e) {
        if (cancelled) return;
        if (e instanceof DOMException && e.name === "AbortError") return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverDeps]);

  // Persist the project locally.
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(project));
    } catch {
      // storage unavailable — non-fatal
    }
  }, [project]);

  const loadPreset = useCallback(async (id: string) => {
    setPresetBusy(true);
    try {
      const preset = await fetchPreset(id);
      setProject(preset);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPresetBusy(false);
    }
  }, []);

  const downloadGcode = useCallback(async () => {
    setExporting(true);
    setExportError(null);
    try {
      const blob = await postExportGcode(project);
      downloadBlob(blob, `${slug(project.name)}.gcode`);
    } catch (e) {
      setExportError(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  }, [project]);

  const exportProject = useCallback(() => {
    const blob = new Blob([JSON.stringify(project, null, 2)], { type: "application/json" });
    downloadBlob(blob, `${slug(project.name)}.json`);
  }, [project]);

  const importProject = useCallback(async (file: File) => {
    try {
      const text = await file.text();
      const data = JSON.parse(text) as Project;
      if (!data || typeof data !== "object" || !data.generator || !data.shape || !data.path || !data.extrusion) {
        throw new Error("That file is not a Mesh Studio project.");
      }
      setProject(data);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read that file.");
    }
  }, []);

  const toggle = useCallback((key: keyof ViewportToggles) => {
    setToggles((t) => ({ ...t, [key]: !t[key] }));
  }, []);

  const resetView = useCallback(() => setResetNonce((n) => n + 1), []);

  // --- derived viewer data ---
  const design = useMemo(() => projectToDesign(project), [project.shape, project.path, project.morphShape, project.generator.id]);
  const viewerPayload = useMemo(() => {
    if (draft) return draftToPayload(draft, project);
    return serverPreview;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, serverPreview, project.generator.id, project.generator.version]);
  // Stats are read by the panel, so keep them fresh on extrusion edits —
  // but not on the name/notes edits (extrusion fields are the only extra
  // inputs beyond the draft itself).
  const statsDeps = useMemo(
    () => ({
      widthMm: project.extrusion.widthMm,
      heightMm: project.extrusion.heightMm,
      printSpeedMmS: project.extrusion.printSpeedMmS,
    }),
    [project.extrusion.widthMm, project.extrusion.heightMm, project.extrusion.printSpeedMmS],
  );
  const stats = useMemo(
    () => (draft ? statsFromDraft(draft, project) : serverPreview?.stats ?? null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draft, serverPreview, statsDeps],
  );

  return (
    <div className="app">
      <aside className="sidebar">
        <header className="sidebar-header">
          <h1>Mesh Studio</h1>
          <p className="tagline">Parametric continuous-mesh toolpaths</p>
        </header>
        <PresetGallery presets={presets} busy={presetBusy} onSelect={loadPreset} />
        <Editor
          project={project}
          onChange={setProject}
          generators={generators}
          printers={printers}
          onExportGcode={downloadGcode}
          onExportProject={exportProject}
          onImportProject={importProject}
          exporting={exporting}
          scrubberU={scrubberU}
          onScrubberChange={setScrubberU}
        />
      </aside>

      <main className="main">
        <div className="viewer-wrap">
          <ErrorBoundary
            name="viewer"
            fallback={
              <div className="viewer-3d viewer-unavailable" role="status">
                <div className="viewer-unavailable-inner">
                  <p className="viewer-unavailable-title">3D viewer crashed</p>
                  <p className="viewer-unavailable-detail">
                    The viewport failed to render. The editor, stats and diagnostics are still available.
                  </p>
                </div>
              </div>
            }
          >
            <Suspense
              fallback={
                <div className="viewer-3d viewer-unavailable" aria-label="3D toolpath preview" role="status">
                  <div className="viewer-unavailable-inner">
                    <p className="viewer-unavailable-title">Loading 3D viewer…</p>
                  </div>
                </div>
              }
            >
              <Viewer3D payload={viewerPayload} toggles={toggles} resetNonce={resetNonce} design={design} scrubberU={scrubberU} />
            </Suspense>
          </ErrorBoundary>
          <Toolbar
            toggles={toggles}
            onToggle={toggle}
            onReset={resetView}
            loading={loading}
          />
          {draft && (
            <div className="draft-badge" role="status">
              Local draft · {draft.points.length.toLocaleString()} pts · server full-res coming up…
            </div>
          )}
          {error && (
            <div className="error-banner" role="alert">
              {error}
            </div>
          )}
          {exportError && (
            <div className="error-banner export-error" role="alert">
              G-code export failed: {exportError}
            </div>
          )}
          {disagreementText && (
            <div className="error-banner disagreement-banner" role="alert">
              ⚠ Local draft and server preview disagree: {disagreementText}. The server payload is shown — this indicates a geometry-core bug; do not trust the local draft.
            </div>
          )}
          <div className="scrubber">
            <label className="scrubber-label" htmlFor="scrubber-height">Section height u</label>
            <input
              id="scrubber-height"
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={scrubberU}
              onChange={(e) => setScrubberU(Number(e.target.value))}
              aria-label="Section height"
            />
            <span className="scrubber-value">{scrubberU.toFixed(2)}</span>
          </div>
        </div>
        <div className="bottom-bar">
          <StatsPanel stats={stats} />
          <DiagnosticsPanel diagnostics={serverPreview?.diagnostics ?? null} />
        </div>
      </main>
    </div>
  );
}
