import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { PriorComparison } from '../api';
import { fmtDate, pathologyName, pct } from '../format';
import { Icon, Spinner } from './ui';

type LayerMode = 'image' | 'map' | 'mask';

interface WindowPreset {
  key: string;
  label: string;
  brightness: number;
  contrast: number;
}

const WINDOW_PRESETS: WindowPreset[] = [
  { key: 'default', label: 'Default', brightness: 100, contrast: 100 },
  { key: 'lung', label: 'Lung', brightness: 115, contrast: 165 },
  { key: 'mediastinum', label: 'Mediastinum', brightness: 98, contrast: 130 },
  { key: 'bone', label: 'Bone', brightness: 128, contrast: 195 },
  { key: 'brain', label: 'Brain', brightness: 104, contrast: 145 },
];

export interface PriorViewState {
  open: boolean;
  loading: boolean;
  error: string | null;
  data: PriorComparison | null;
  image: string | null;
}

/**
 * Multimodal diagnostic viewer:
 * - Original, Grad-CAM / attribution heatmap, and optional segmentation mask overlay layers
 * - Zoom (wheel/buttons), pan (drag), brightness/contrast, radiological window/level presets, invert
 * - Multi-frame / multi-slice scrubbing and cine playback when a series provides multiple frames
 * - Side-by-side prior study comparison wired to `prior_comparison`
 * - DICOM metadata inspector drawer
 */
export default function Viewer({
  preview,
  heatmap,
  mask = null,
  frames,
  modality = null,
  dicomMetadata = null,
  priorState,
  onTogglePrior,
}: {
  preview: string | null;
  heatmap: string | null;
  mask?: string | null;
  frames?: string[];
  modality?: string | null;
  dicomMetadata?: Record<string, string | number> | null;
  priorState?: PriorViewState;
  onTogglePrior?: () => void;
}) {
  const sliceList = useMemo(() => {
    if (frames && frames.length > 0) return frames;
    return preview ? [preview] : [];
  }, [frames, preview]);

  const [mode, setMode] = useState<LayerMode>('image');
  const [preset, setPreset] = useState<string>('default');
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [brightness, setBrightness] = useState(100);
  const [contrast, setContrast] = useState(100);
  const [invert, setInvert] = useState(false);
  const [sliceIndex, setSliceIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [fps, setFps] = useState(8);
  const [showMeta, setShowMeta] = useState(false);
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null);

  const safeSlice = Math.min(sliceIndex, Math.max(0, sliceList.length - 1));
  const activeSlice = sliceList[safeSlice] ?? preview;
  const src = mode === 'map' && heatmap ? heatmap : activeSlice;
  const filterCss = `brightness(${brightness}%) contrast(${contrast}%)${invert && mode !== 'map' ? ' invert(1)' : ''}`;
  const clampZoom = (z: number) => Math.min(8, Math.max(1, z));
  const metaEntries = dicomMetadata ? Object.entries(dicomMetadata) : [];
  const hasMultipleSlices = sliceList.length > 1;
  const isComparing = Boolean(priorState?.open);

  useEffect(() => {
    if (!playing || !hasMultipleSlices) return;
    const id = window.setInterval(() => {
      setSliceIndex((i) => (i + 1) % sliceList.length);
    }, Math.round(1000 / fps));
    return () => window.clearInterval(id);
  }, [playing, hasMultipleSlices, sliceList.length, fps]);

  const reset = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setBrightness(100);
    setContrast(100);
    setPreset('default');
    setInvert(false);
    setPlaying(false);
  };

  function applyPreset(p: WindowPreset) {
    setPreset(p.key);
    setBrightness(p.brightness);
    setContrast(p.contrast);
  }

  function onWheel(e: React.WheelEvent) {
    if (hasMultipleSlices && e.shiftKey) {
      e.preventDefault();
      setSliceIndex((i) => {
        const next = i + (e.deltaY > 0 ? 1 : -1);
        return Math.max(0, Math.min(sliceList.length - 1, next));
      });
      return;
    }
    const next = clampZoom(zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12));
    setZoom(next);
    if (next === 1) setPan({ x: 0, y: 0 });
  }

  function onKey(e: React.KeyboardEvent) {
    const step = 40;
    if (e.key === '+' || e.key === '=') setZoom((z) => clampZoom(z * 1.2));
    else if (e.key === '-') setZoom((z) => clampZoom(z / 1.2));
    else if (e.key === '0') reset();
    else if (e.key === 'ArrowLeft') setPan((p) => ({ ...p, x: p.x + step }));
    else if (e.key === 'ArrowRight') setPan((p) => ({ ...p, x: p.x - step }));
    else if (e.key === 'ArrowUp') setPan((p) => ({ ...p, y: p.y + step }));
    else if (e.key === 'ArrowDown') setPan((p) => ({ ...p, y: p.y - step }));
    else if (e.key === '[' && hasMultipleSlices) setSliceIndex((i) => Math.max(0, i - 1));
    else if (e.key === ']' && hasMultipleSlices) setSliceIndex((i) => Math.min(sliceList.length - 1, i + 1));
    else if (e.key === ' ' && hasMultipleSlices) setPlaying((p) => !p);
    else if (e.key.toLowerCase() === 'h' && heatmap) setMode((m) => (m === 'map' ? 'image' : 'map'));
    else if (e.key.toLowerCase() === 'm' && mask) setMode((m) => (m === 'mask' ? 'image' : 'mask'));
    else return;
    e.preventDefault();
  }

  const changedFindings = priorState?.data?.findings.filter((f) => f.change !== 'not flagged') ?? [];

  return (
    <div className="viewer">
      {isComparing ? (
        <div className="viewer-compare">
          <div className="viewer-pane" style={{ height: 'min(58vh, 620px)' }}>
            <span className="viewer-pane-label">Current{modality ? ` · ${modality}` : ''}</span>
            {src ? <img src={src} alt="Current study" style={{ filter: filterCss }} /> : <span className="muted">No image</span>}
            {mode === 'mask' && mask && <img src={mask} alt="" className="viewer-overlay-mask" aria-hidden="true" />}
          </div>
          <div className="viewer-pane" style={{ height: 'min(58vh, 620px)' }}>
            <span className="viewer-pane-label">
              Prior{priorState?.data?.prior ? ` · ${fmtDate(priorState.data.prior.date)}` : ''}
            </span>
            {priorState?.loading ? (
              <span className="row muted">
                <Spinner /> Loading prior…
              </span>
            ) : priorState?.error ? (
              <span className="muted" style={{ padding: 16, textAlign: 'center', fontSize: 13 }}>
                {priorState.error}
              </span>
            ) : priorState?.image ? (
              <img src={priorState.image} alt="Prior study" style={{ filter: filterCss }} />
            ) : (
              <span className="muted" style={{ padding: 16, textAlign: 'center', fontSize: 13 }}>
                {priorState?.data?.note || 'No prior study image available.'}
              </span>
            )}
          </div>
        </div>
      ) : (
        <div
          className="viewer-stage"
          tabIndex={0}
          role="img"
          aria-label={
            mode === 'map'
              ? 'AI attribution heatmap. Use plus and minus to zoom, arrows to pan, H to toggle.'
              : mode === 'mask'
                ? 'Segmentation mask overlay. Use plus and minus to zoom, arrows to pan, M to toggle.'
                : `${modality || 'Medical'} study viewer. Use plus and minus to zoom, arrows to pan, H for heatmap.`
          }
          onWheel={onWheel}
          onKeyDown={onKey}
          onPointerDown={(e) => {
            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
          }}
          onPointerMove={(e) => {
            if (!drag.current) return;
            setPan({ x: drag.current.px + (e.clientX - drag.current.x), y: drag.current.py + (e.clientY - drag.current.y) });
          }}
          onPointerUp={() => (drag.current = null)}
          onDoubleClick={reset}
        >
          {src ? (
            <img
              src={src}
              alt=""
              draggable={false}
              style={{
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                filter: filterCss,
              }}
            />
          ) : (
            <span className="muted">No image</span>
          )}
          {mode === 'mask' && mask && (
            <img
              src={mask}
              alt=""
              draggable={false}
              className="viewer-overlay-mask"
              style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
            />
          )}
          {mode === 'map' && <span className="overlay-note">Grad-CAM: warmer = more influence on the top finding</span>}
          {mode === 'mask' && mask && <span className="overlay-note">Segmentation mask overlay</span>}
          {hasMultipleSlices && (
            <span className="overlay-note" style={{ right: 12, left: 'auto' }}>
              Slice {safeSlice + 1} / {sliceList.length}
            </span>
          )}
        </div>
      )}

      {hasMultipleSlices && (
        <div className="viewer-cine" aria-label="Slice navigation and cine playback">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setSliceIndex((i) => Math.max(0, i - 1))}
            disabled={safeSlice === 0}
            aria-label="Previous slice"
          >
            Prev
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setPlaying((p) => !p)}
            aria-pressed={playing}
          >
            {playing ? 'Pause' : 'Cine'}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setSliceIndex((i) => Math.min(sliceList.length - 1, i + 1))}
            disabled={safeSlice === sliceList.length - 1}
            aria-label="Next slice"
          >
            Next
          </button>
          <input
            type="range"
            min={0}
            max={sliceList.length - 1}
            value={safeSlice}
            aria-label="Slice index"
            onChange={(e) => {
              setPlaying(false);
              setSliceIndex(Number(e.target.value));
            }}
          />
          <span className="tnum muted" style={{ fontSize: 12 }}>
            {safeSlice + 1}/{sliceList.length}
          </span>
          <select
            className="input"
            style={{ width: 82, height: 28, fontSize: 12 }}
            value={fps}
            aria-label="Cine playback speed"
            onChange={(e) => setFps(Number(e.target.value))}
          >
            <option value={6}>6 fps</option>
            <option value={8}>8 fps</option>
            <option value={12}>12 fps</option>
            <option value={24}>24 fps</option>
          </select>
        </div>
      )}

      <div className="viewer-tools">
        <div className="seg" role="group" aria-label="Image layer">
          <button type="button" aria-pressed={mode === 'image'} onClick={() => setMode('image')}>
            Original
          </button>
          <button type="button" aria-pressed={mode === 'map'} onClick={() => setMode('map')} disabled={!heatmap} title="Toggle with H">
            Grad-CAM
          </button>
          <button type="button" aria-pressed={mode === 'mask'} onClick={() => setMode('mask')} disabled={!mask} title="Toggle with M">
            Mask
          </button>
        </div>

        <label className="slider">
          W/L
          <select
            className="input"
            style={{ width: 120, height: 28, fontSize: 12 }}
            value={preset}
            onChange={(e) => {
              const found = WINDOW_PRESETS.find((p) => p.key === e.target.value);
              if (found) applyPreset(found);
            }}
            aria-label="Window/level preset"
            title="Display contrast preset (not calibrated Hounsfield units)"
          >
            {WINDOW_PRESETS.map((p) => (
              <option key={p.key} value={p.key}>
                {p.label}
              </option>
            ))}
          </select>
        </label>

        <div className="row" style={{ gap: 2 }}>
          <button type="button" className="btn btn-quiet icon-btn" onClick={() => setZoom((z) => clampZoom(z / 1.25))} aria-label="Zoom out">
            <Icon name="zoomOut" />
          </button>
          <span className="tnum muted" style={{ width: 44, textAlign: 'center', fontSize: 12 }}>
            {Math.round(zoom * 100)}%
          </span>
          <button type="button" className="btn btn-quiet icon-btn" onClick={() => setZoom((z) => clampZoom(z * 1.25))} aria-label="Zoom in">
            <Icon name="zoomIn" />
          </button>
        </div>

        <label className="slider">
          Brightness
          <input
            type="range"
            min={40}
            max={200}
            value={brightness}
            onChange={(e) => {
              setPreset('custom');
              setBrightness(Number(e.target.value));
            }}
          />
        </label>
        <label className="slider">
          Contrast
          <input
            type="range"
            min={40}
            max={250}
            value={contrast}
            onChange={(e) => {
              setPreset('custom');
              setContrast(Number(e.target.value));
            }}
          />
        </label>
        <label className="slider" style={{ gap: 6 }}>
          <input type="checkbox" checked={invert} onChange={(e) => setInvert(e.target.checked)} style={{ width: 'auto' }} disabled={mode === 'map'} />
          Invert
        </label>

        {onTogglePrior && (
          <button type="button" className="btn btn-ghost btn-sm" aria-pressed={isComparing} onClick={onTogglePrior}>
            {isComparing ? 'Exit compare' : 'Compare prior'}
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" aria-pressed={showMeta} onClick={() => setShowMeta((v) => !v)}>
          DICOM info
        </button>
        <button type="button" className="btn btn-quiet btn-sm" onClick={reset} title="Reset view (0 or double-click)">
          <Icon name="reset" /> Reset
        </button>
      </div>

      {isComparing && priorState?.data && (
        <div className="prior-deltas">
          <div className="row wrap" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
            <strong>Prior comparison</strong>
            <span className="muted" style={{ fontSize: 12 }}>
              {priorState.data.note}
            </span>
          </div>
          {priorState.data.same_model === false && (
            <div className="alert alert-info" style={{ marginBottom: 8, fontSize: 12 }}>
              Different model versions ({priorState.data.prior?.model_name || 'unknown'} vs {priorState.data.model_name || 'current'}). Compare images directly.
            </div>
          )}
          {changedFindings.length > 0 ? (
            <div className="row wrap" style={{ gap: 8 }}>
              {changedFindings.map((f) => (
                <span key={f.finding} className="pill" style={{ background: 'var(--s2)', color: 'var(--text-2)' }}>
                  {pathologyName(f.finding)}: {f.change}
                  {f.probability_change != null ? ` (${f.probability_change >= 0 ? '+' : ''}${pct(f.probability_change)})` : ''}
                </span>
              ))}
            </div>
          ) : (
            <span className="muted">No flagged finding changes compared with the prior study.</span>
          )}
        </div>
      )}

      {showMeta && (
        <div className="viewer-meta-drawer" role="region" aria-label="DICOM metadata inspector">
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
            <strong style={{ fontSize: 12.5 }}>DICOM Metadata Inspector</strong>
            <button type="button" className="btn btn-quiet btn-sm" onClick={() => setShowMeta(false)}>
              Close
            </button>
          </div>
          {metaEntries.length > 0 ? (
            <dl>
              {metaEntries.map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{String(v)}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
              No DICOM header metadata available (non-DICOM image or header tags not present).
            </p>
          )}
        </div>
      )}
    </div>
  );
}
