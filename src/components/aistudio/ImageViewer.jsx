import React, { useCallback, useEffect, useRef, useState } from 'react';

const STEPS = [25, 50, 75, 100, 150, 200, 300, 400];

/** Zoomable, pannable image with a fullscreen mode. Zoom is relative to "fit". */
export default function ImageViewer({ src, alt, height = 300 }) {
  const [zoom, setZoom] = useState(100);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [full, setFull] = useState(false);
  const drag = useRef(null);

  useEffect(() => { setZoom(100); setPan({ x: 0, y: 0 }); }, [src]);
  useEffect(() => {
    if (!full) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setFull(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [full]);

  const step = useCallback((dir) => {
    setZoom((z) => {
      const i = STEPS.findIndex((s) => s >= z);
      const next = STEPS[Math.min(Math.max((i === -1 ? STEPS.length - 1 : i) + dir, 0), STEPS.length - 1)];
      if (next <= 100) setPan({ x: 0, y: 0 });
      return next;
    });
  }, []);

  const onWheel = (e) => { e.preventDefault(); step(e.deltaY < 0 ? 1 : -1); };
  const onDown = (e) => { if (zoom > 100) drag.current = { x: e.clientX - pan.x, y: e.clientY - pan.y }; };
  const onMove = (e) => { if (drag.current) setPan({ x: e.clientX - drag.current.x, y: e.clientY - drag.current.y }); };
  const onUp = () => { drag.current = null; };

  if (!src) return <div className="ais-viewer ais-viewer-empty" style={{ height }}>No image yet</div>;

  const stage = (
    <div className={`ais-viewer-stage${zoom > 100 ? ' ais-grab' : ''}`} onWheel={onWheel} onMouseDown={onDown}
      onMouseMove={onMove} onMouseUp={onUp} onMouseLeave={onUp} onDoubleClick={() => setFull((f) => !f)}>
      <img src={src} alt={alt} draggable={false}
        style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom / 100})` }} />
    </div>
  );
  const tools = (
    <div className="ais-viewer-tools">
      <button onClick={() => step(-1)} aria-label="Zoom out">−</button>
      <span>{zoom}%</span>
      <button onClick={() => step(1)} aria-label="Zoom in">+</button>
      <button onClick={() => { setZoom(100); setPan({ x: 0, y: 0 }); }}>Fit</button>
      <button onClick={() => setFull((f) => !f)}>{full ? 'Close' : 'Fullscreen'}</button>
    </div>
  );

  if (full) {
    return (
      <>
        <div className="ais-viewer" style={{ height }}><div className="ais-viewer-empty">Open in fullscreen</div></div>
        <div className="ais-viewer-full" role="dialog" aria-label={alt}>{tools}{stage}</div>
      </>
    );
  }
  return <div className="ais-viewer" style={{ height }}>{tools}{stage}</div>;
}
