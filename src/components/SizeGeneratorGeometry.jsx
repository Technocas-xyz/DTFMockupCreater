import React from 'react';

// What the Size Generator worked out about the garment from its pixels: the
// garment's own size inside the canvas, its proportions, and two suggestions
// (a size from its shape, and real measurements from the file's resolution).
const pct = (v) => `${Math.round(v * 100)}%`;
const inches = (v) => `${v.toFixed(2).replace(/\.?0+$/, '')}"`;

function SizeGeneratorGeometry({ source, baseSize, shape, shapeStatus, dpiSizing, onUseSize, onUseDpi }) {
  const g = source.geometry;
  const { trim, original } = source;
  const m = g?.measures;
  return (
    <div className="sg-geo">
      <h4>What the page sees</h4>
      <ul>
        <li>
          The garment is <b>{trim.w} × {trim.h}px</b>, {pct(trim.w / original.w)} of the width and {pct(trim.h / original.h)} of the height of the image.
          {' '}All sizes are worked out from the garment itself, not from the canvas.
        </li>
        {m && (
          <>
            <li>Sleeve span ÷ length: <b>{m.aspect.toFixed(2)}</b></li>
            <li>Body: <b>{pct(m.bodyRatio)}</b> of the sleeve span{m.armpit !== null ? <>; the sleeves end <b>{pct(m.armpit)}</b> of the way down</> : <>; no sleeves stand out</>}</li>
            <li>{m.neckRatio !== null ? <>Neck opening: <b>{pct(m.neckRatio)}</b> of the sleeve span</> : <>No neck opening seen (a back view, or a hood)</>}</li>
          </>
        )}
        {!m && <li>The garment could not be told apart from the background by shape, so the image was trimmed by its pixels only.</li>}
      </ul>
      {g?.others > 0 && (
        <p className="sg-warn">{g.others === 1 ? 'Another object' : `${g.others} other objects`} nearly as big as the garment {g.others === 1 ? 'was' : 'were'} found in the image. Only the largest is used. If that is the wrong one, crop the image first.</p>
      )}
      {shapeStatus === 'suggest' && (
        <p className="sg-hint">
          By its proportions (span ÷ length {m.aspect.toFixed(2)}) this garment looks closest to a <b>{shape.size}</b> ({shape.ratio.toFixed(2)}), not {baseSize}.{' '}
          <button className="sg-link" onClick={() => onUseSize(shape.size)}>Use {shape.size}</button>
        </p>
      )}
      {shapeStatus === 'fits' && <p className="sg-hint">Its proportions fit size {baseSize}.</p>}
      {dpiSizing && (
        <p className="sg-hint">
          The file says <b>{dpiSizing.dpi} pixels per inch</b>, so the garment measures <b>{inches(dpiSizing.length)} long × {inches(dpiSizing.width)} wide</b>.{' '}
          <button className="sg-link" onClick={onUseDpi}>Use these measurements</button>
        </p>
      )}
    </div>
  );
}

export default SizeGeneratorGeometry;
