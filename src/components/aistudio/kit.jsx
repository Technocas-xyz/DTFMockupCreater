import React from 'react';

const STATUS_TONE = {
  'Awaiting Approval': 'wait',
  Planned: 'wait',
  Rejected: 'bad',
  Failed: 'bad',
  'Manual Review Required': 'warn',
  'Astra Queued': 'wait',
  'Astra Processing': 'busy',
  'Astra Completed': 'ok',
  Cropping: 'busy',
  Cropped: 'ok',
  Excluded: 'bad',
  'Flare Completed': 'ok',
  Completed: 'ok',
};

export function StatusPill({ status }) {
  const tone = STATUS_TONE[status] || (/Queued/.test(status || '') ? 'wait' : /Processing/.test(status || '') ? 'busy' : /Completed|Ready/.test(status || '') ? 'ok' : 'wait');
  return <span className={`ais-pill ais-tone-${tone}`}>{status}</span>;
}

export function Pager({ page, perPage, total, onPage, onPerPage }) {
  const pages = Math.max(1, Math.ceil(total / perPage));
  return (
    <div className="ais-pager">
      <span>{total ? `${(page - 1) * perPage + 1}–${Math.min(page * perPage, total)} of ${total}` : '0 items'}</span>
      <button disabled={page <= 1} onClick={() => onPage(page - 1)}>Prev</button>
      <span>Page {page} / {pages}</span>
      <button disabled={page >= pages} onClick={() => onPage(page + 1)}>Next</button>
      <select value={perPage} onChange={(e) => onPerPage(Number(e.target.value))}>
        {[10, 25, 50, 100].map((n) => <option key={n} value={n}>{n} / page</option>)}
      </select>
    </div>
  );
}

export function Modal({ title, onClose, children, wide }) {
  return (
    <div className="ais-modal-back" onClick={onClose}>
      <div className={`ais-modal${wide ? ' ais-modal-wide' : ''}`} onClick={(e) => e.stopPropagation()}>
        <div className="ais-modal-head"><h2>{title}</h2><button onClick={onClose} aria-label="Close">×</button></div>
        <div className="ais-modal-body">{children}</div>
      </div>
    </div>
  );
}

export function useDebounced(value, ms = 300) {
  const [v, setV] = React.useState(value);
  React.useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function Notice({ notice, onClose }) {
  if (!notice) return null;
  return (
    <div className={`ais-notice ais-notice-${notice.kind || 'info'}`}>
      <span>{notice.text}</span>
      <button onClick={onClose} aria-label="Dismiss">×</button>
    </div>
  );
}
