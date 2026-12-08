/**
 * Mesh Studio production benchmark.
 *
 * Measures the production build (web/dist) served by the FastAPI process
 * (services/api) in headless Chromium, cold and warm, and prints + writes a
 * JSON report. The same script is what the review council runs — it is
 * self-contained: it builds the frontend if web/dist is missing, spawns the
 * production server itself, and kills it on exit.
 *
 * Usage:
 *   node bench/benchmark.mjs [--skip-build]
 *
 * Environment:
 *   BENCH_PORT   port for the production server (default: random high port)
 *   BENCH_BUILD  set to "0" to skip the production build check
 *
 * Metrics (all ms unless noted):
 *   navMs           navigationStart -> window load event
 *   fcpMs           first contentful paint (performance entries)
 *   draftMs         navigationStart -> local-draft badge visible
 *   serverMs        navigationStart -> draft badge gone (server preview applied)
 *   canvasMs        navigationStart -> first <canvas> visible (lazy 3D chunk loaded)
 *   longTasks       count of >50ms long tasks during the load (with durations)
 *   idleRenders     real viewer renders over ~3s idle window (warm run)
 *   orbitFrames     rAF frames + real renders during a drag (warm run)
 *   interactionMs   fill a numeric field -> local-draft badge visible (warm run)
 *   apiPreviewMs    server-side POST /api/preview latency (cold: 1st, warm: 2nd)
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_DIR, "..");
const API_DIR = path.join(REPO_ROOT, "services", "api");
const UVICORN = path.join(REPO_ROOT, ".venv", "bin", "uvicorn");
// Per-run port: the default is a random high port so concurrent benches (or a
// stale server on the default) never silently attach to a foreign process.
const PORT = Number(process.env.BENCH_PORT || 20000 + Math.floor(Math.random() * 20000));
const BASE = `http://127.0.0.1:${PORT}`;
const SKIP_BUILD = process.argv.includes("--skip-build");

// The flagship interaction path (live local draft + debounced server preview)
// is exercised by a morph-mesh preset. The seed is built from the server-
// validated preset (exactly what the app loads when a user picks a preset),
// not the raw file — the server fills defaults the TS side does not.
let SEED_SCRIPT = "";
function seedScriptFor(project) {
  return `
  try {
    localStorage.setItem("mesh-studio:project:v1", ${JSON.stringify(JSON.stringify(project))});
  } catch { /* storage unavailable */ }
`;
}
const RESULTS_DIR = path.join(WEB_DIR, "bench", "results");

function log(msg) {
  console.log(`[bench] ${msg}`);
}

async function run(cmd, args, opts = {}) {
  const { spawnSync } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "inherit", cwd: opts.cwd ?? REPO_ROOT, env: process.env });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with code ${code}`))));
    child.on("error", reject);
  });
}

async function waitForHealth(server, timeoutMs = 90000) {
  const start = Date.now();
  for (;;) {
    // Our child must still be running — a foreign server answering the same
    // port (or a crashed child) must not pass as healthy.
    if (server.exitCode !== null || server.killed) {
      throw new Error(`production server exited early (code ${server.exitCode}) — see server log tail`);
    }
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() - start > timeoutMs) throw new Error(`server did not become healthy within ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 250));
  }
}


async function fetchPreset(id) {
  const res = await fetch(`${BASE}/api/presets/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`GET /api/presets/${id} failed (${res.status})`);
  return res.json();
}

async function timePreview(project) {
  const start = Date.now();
  const res = await fetch(`${BASE}/api/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(project),
  });
  const ms = Date.now() - start;
  if (!res.ok) throw new Error(`POST /api/preview failed (${res.status})`);
  return ms;
}

// Runs before any page script. Observes long tasks and records the badge's
// real appearance/disappearance moments — locator.waitFor's retry backoff
// ([0,20,50,100,100,500]ms) and IPC round-trips blocked by a busy main thread
// both report hundreds of ms of polling latency regardless of when the badge
// actually appears, so both are avoided.
const PAGE_METRICS_SCRIPT = `
  (function () {
    window.__bench = { longTasks: 0, longTaskMs: 0, longTaskMaxMs: 0 };
    window.__t0 = performance.now();
    window.__badgeAt = null;
    window.__badgeGoneAt = null;
    window.__badgeWasVisible = false;
    window.__canvasAt = null;
    const start = () => {
      const obs = new MutationObserver(() => {
        const badge = document.querySelector(".draft-badge");
        if (badge && !window.__badgeWasVisible) {
          if (window.__badgeAt === null) window.__badgeAt = performance.now() - window.__t0;
          window.__badgeWasVisible = true;
        }
        if (!badge && window.__badgeWasVisible) {
          if (window.__badgeGoneAt === null) window.__badgeGoneAt = performance.now() - window.__t0;
          window.__badgeWasVisible = false;
        }
        // Time to first 3D frame: the canvas only appears once the lazy
        // viewer chunk has loaded and the mount effect has run.
        if (window.__canvasAt === null && document.querySelector(".viewer-3d canvas")) {
          window.__canvasAt = performance.now() - window.__t0;
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
    };
    if (document.documentElement) start();
    else {
      const iv = setInterval(() => { if (document.documentElement) { clearInterval(iv); start(); } }, 1);
      setTimeout(() => clearInterval(iv), 10000);
    }
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        window.__bench.longTasks++;
        window.__bench.longTaskMs += entry.duration;
        window.__bench.longTaskMaxMs = Math.max(window.__bench.longTaskMaxMs, entry.duration);
      }
    });
    try { observer.observe({ type: "longtask", buffered: true }); } catch { /* unsupported */ }
  })();
`;

async function collectLoadMetrics(page, contextName) {
  // Init scripts (seed + metrics observer) are registered once, in main(),
  // before the cold navigation — the warm run reuses the same registration.
  const navStart = Date.now();
  await page.goto(BASE, { waitUntil: "load", timeout: 60000 });
  const navMs = Date.now() - navStart;

  // The badge appears/disappears moments are recorded in-page by the tracker
  // observer (see PAGE_METRICS_SCRIPT). Wait for the server reconciliation
  // (badge gone), then read both timestamps. Paint entries are read AFTER
  // this wait — they populate 50-650ms after `load`, so reading them
  // immediately after the goto misses them entirely.
  await page
    .evaluate(() => new Promise((resolve) => {
      if (window.__badgeGoneAt !== null) return resolve(window.__badgeGoneAt);
      const iv = setInterval(() => {
        if (window.__badgeGoneAt !== null) { clearInterval(iv); resolve(window.__badgeGoneAt); }
      }, 20);
      setTimeout(() => { clearInterval(iv); resolve(window.__badgeGoneAt); }, 30000);
    }))
    .catch(() => null);

  const draftMs = await page.evaluate(() => window.__badgeAt ?? null);
  const serverMs = await page.evaluate(() => window.__badgeGoneAt ?? null);
  const canvasMs = await page.evaluate(() => window.__canvasAt ?? null);
  const fcpMs = await page.evaluate(() => {
    const entries = performance.getEntriesByType("paint");
    const fcp = entries.find((e) => e.name === "first-contentful-paint");
    const fp = entries.find((e) => e.name === "first-paint");
    return { fcpMs: fcp ? fcp.startTime : null, firstPaintMs: fp ? fp.startTime : null };
  });

  const longTasks = await page.evaluate(() => window.__bench?.longTasks ?? null);
  const longTaskMs = await page.evaluate(() => window.__bench?.longTaskMs ?? null);
  const longTaskMaxMs = await page.evaluate(() => window.__bench?.longTaskMaxMs ?? null);
  const statsReady = await page.locator(".stats-grid .stat-value").first().isVisible().catch(() => false);
  const canvasVisible = await page.locator("canvas").first().isVisible().catch(() => false);

  return { contextName, navMs, fcpMs: fcpMs?.fcpMs ?? null, firstPaintMs: fcpMs?.firstPaintMs ?? null, draftMs, serverMs, canvasMs, longTasks, longTaskMs, longTaskMaxMs, statsReady, canvasVisible };
}

async function measureFps(page, durationMs = 3000) {
  // Count real viewer renders (the viewer renders on demand — an idle
  // viewer produces ~0 renders even though rAF cadence stays at 60fps).
  return page.evaluate((ms) => {
    return new Promise((resolve) => {
      const w = window;
      const start = w.__viewerRenders ?? 0;
      const t0 = performance.now();
      function frame() {
        if (performance.now() - t0 < ms) requestAnimationFrame(frame);
        else {
          const renders = (w.__viewerRenders ?? 0) - start;
          resolve({ renders, ms, fps: renders / (ms / 1000) });
        }
      }
      requestAnimationFrame(frame);
    });
  }, durationMs);
}

async function measureOrbit(page) {
  // Drag the canvas to rotate the camera and record real frame deltas +
  // actual viewer renders DURING the drag. Idle renders are ~0 by design
  // (render-on-demand), so this is the honest fluidity signal — and it
  // reports frame-time (what the user feels), not raw render count.
  const box = await page.locator(".viewer-3d canvas").first().boundingBox();
  if (!box) return null;
  const w = box.width, h = box.height;
  const cx = box.x + w / 2, cy = box.y + h / 2;
  const recording = page.evaluate((ms) => {
    return new Promise((resolve) => {
      const deltas = [];
      const start = window.__viewerRenders ?? 0;
      let last = null;
      const t0 = performance.now();
      function frame(t) {
        if (last !== null) deltas.push(t - last);
        last = t;
        if (performance.now() - t0 < ms) requestAnimationFrame(frame);
        else resolve({ deltas, renders: (window.__viewerRenders ?? 0) - start });
      }
      requestAnimationFrame(frame);
    });
  }, 600);
  const t0 = Date.now();
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + w * 0.28, cy + h * 0.18, { steps: 12 });
  await page.mouse.up();
  const result = await recording;
  const ms = Date.now() - t0;
  const mean = result.deltas.length ? result.deltas.reduce((a, b) => a + b, 0) / result.deltas.length : 0;
  const sorted = [...result.deltas].sort((a, b) => a - b);
  const p95 = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 0;
  return { frames: result.deltas.length, renders: result.renders, ms, meanMs: mean, p95Ms: p95, fps: mean ? 1000 / mean : 0 };
}

async function measureInteraction(page) {
  // Type a fresh value into the rise-per-turn field and time the draft badge.
  // In-page observer set up right before the fill — locator.waitFor's retry
  // backoff would otherwise report ~300ms of polling latency.
  const input = page.locator("label:has-text('Rise per turn') input");
  const current = await input.inputValue();
  const next = Math.min(50, Math.max(0.01, Number(current) * 0.9)); // a small change
  const badgePromise = page.evaluate(() => new Promise((resolve) => {
    const t0 = performance.now();
    const obs = new MutationObserver(() => {
      if (document.querySelector(".draft-badge")) {
        obs.disconnect();
        resolve(performance.now() - t0);
      }
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => { obs.disconnect(); resolve(null); }, 5000);
  }));
  await input.fill(String(Math.round(next * 100) / 100));
  try {
    return await badgePromise;
  } finally {
    await input.fill(current); // restore (best effort; the server preview re-applies anyway)
  }
}

async function main() {
  if (!SKIP_BUILD) {
    const dist = path.join(WEB_DIR, "dist", "index.html");
    if (!existsSync(dist)) {
      log("web/dist missing — building production frontend (npm run build)");
      await run("npm", ["run", "build"], { cwd: WEB_DIR });
    } else {
      log("web/dist present (production build)");
    }
  }

  if (!existsSync(UVICORN)) throw new Error(`uvicorn not found at ${UVICORN} (create the venv first)`);

  log(`starting production server on port ${PORT}`);
  const server = spawn(UVICORN, ["app.main:app", "--port", String(PORT)], {
    cwd: API_DIR,
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  let serverLog = "";
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));

  const cleanup = () => {
    if (server.exitCode === null) {
      server.kill("SIGTERM");
    }
  };
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(143); });

  try {
    await waitForHealth(server);
    log("server healthy");

    const browser = await chromium.launch();

    // --- warm/cold preset fetch for API latency ---
    const preset = await fetchPreset("circle_to_star");
    SEED_SCRIPT = seedScriptFor(preset);

    // Register the init scripts ONCE, before any navigation. They re-run on
    // every navigation (fresh window, fresh counters) and must not be
    // re-registered for the warm run — a second registration would install a
    // second PerformanceObserver on the same counter and double-count
    // longTasks.
    const coldContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const coldPage = await coldContext.newPage();
    await coldPage.addInitScript(SEED_SCRIPT);
    await coldPage.addInitScript(PAGE_METRICS_SCRIPT);

    // Cold: fresh context, fresh server already up but first-hit paths.
    const coldMetrics = await collectLoadMetrics(coldPage, "cold");
    const coldPreview = await timePreview(preset);
    log(`cold: nav=${coldMetrics.navMs}ms fcp=${coldMetrics.fcpMs}ms draft=${coldMetrics.draftMs}ms server=${coldMetrics.serverMs}ms preview=${coldPreview}ms longTasks=${coldMetrics.longTasks}`);
    if (coldMetrics.draftMs === null) log("[bench] WARNING: cold draft badge never appeared — check the app");

    // Warm: same context, reload (browser cache + server warm).
    const warmMetrics = await collectLoadMetrics(coldPage, "warm");
    const fps = await measureFps(coldPage, 3000);
    const orbit = await measureOrbit(coldPage);
    const interactionMs = await measureInteraction(coldPage);
    const warmPreview = await timePreview(preset);
    log(`warm: nav=${warmMetrics.navMs}ms fcp=${warmMetrics.fcpMs}ms draft=${warmMetrics.draftMs}ms server=${warmMetrics.serverMs}ms preview=${warmPreview}ms longTasks=${warmMetrics.longTasks} idleRenders=${fps?.renders ?? "n/a"} orbitFrames=${orbit?.frames ?? "n/a"} orbitRenders=${orbit?.renders ?? "n/a"} orbitP95=${orbit?.p95Ms?.toFixed(1) ?? "n/a"}ms interaction=${interactionMs}ms`);

    await coldContext.close();
    await browser.close();

    const report = {
      timestamp: new Date().toISOString(),
      base: BASE,
      viewport: { width: 1440, height: 900 },
      cold: { ...coldMetrics, apiPreviewMs: coldPreview },
      warm: { ...warmMetrics, apiPreviewMs: warmPreview, idleRenders: fps?.renders ?? null, orbitFrames: orbit?.frames ?? null, orbitRenders: orbit?.renders ?? null, orbitMeanMs: orbit?.meanMs ?? null, orbitP95Ms: orbit?.p95Ms ?? null, orbitMs: orbit?.ms ?? null, interactionMs },
    };

    mkdirSync(RESULTS_DIR, { recursive: true });
    const stamp = report.timestamp.replace(/[:.]/g, "-");
    writeFileSync(path.join(RESULTS_DIR, `${stamp}.json`), JSON.stringify(report, null, 2));
    writeFileSync(path.join(RESULTS_DIR, "latest.json"), JSON.stringify(report, null, 2));

    console.log("\n=== Mesh Studio benchmark ===");
    console.log(`COLD  nav=${coldMetrics.navMs}ms  fcp=${coldMetrics.fcpMs}ms  firstPaint=${coldMetrics.firstPaintMs}ms  draft=${coldMetrics.draftMs}ms  server=${coldMetrics.serverMs}ms  firstCanvas=${coldMetrics.canvasMs}ms  preview=${coldPreview}ms  longTasks=${coldMetrics.longTasks}(${coldMetrics.longTaskMs}ms,max=${coldMetrics.longTaskMaxMs}ms)  canvas=${coldMetrics.canvasVisible} stats=${coldMetrics.statsReady}`);
    console.log(`WARM  nav=${warmMetrics.navMs}ms  fcp=${warmMetrics.fcpMs}ms  firstPaint=${warmMetrics.firstPaintMs}ms  draft=${warmMetrics.draftMs}ms  server=${warmMetrics.serverMs}ms  firstCanvas=${warmMetrics.canvasMs}ms  preview=${warmPreview}ms  longTasks=${warmMetrics.longTasks}(${warmMetrics.longTaskMs}ms,max=${warmMetrics.longTaskMaxMs}ms)  canvas=${warmMetrics.canvasVisible} stats=${warmMetrics.statsReady}`);
    console.log(`FPS   idle=${fps?.renders ?? 0} renders in 3s  orbit=${orbit?.frames ?? 0} frames / ${orbit?.renders ?? 0} renders (mean=${orbit?.meanMs?.toFixed(1)}ms p95=${orbit?.p95Ms?.toFixed(1)}ms)  interaction=${interactionMs}ms`);
    console.log(`Report: ${path.join(RESULTS_DIR, "latest.json")}`);
  } catch (err) {
    console.error("[bench] failed:", err);
    if (serverLog) console.error("[bench] server log tail:\n" + serverLog.split("\n").slice(-20).join("\n"));
    cleanup();
    process.exitCode = 1;
  } finally {
    cleanup();
  }
}

main();
