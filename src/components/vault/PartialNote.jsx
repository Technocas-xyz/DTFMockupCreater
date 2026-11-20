import React from 'react';

/**
 * Shown while Printshop has no per-view studio route (docs/vault-studio-endpoints.md):
 * the rows are the right files, but the columns only Printshop's view query works out
 * (agent, order type, sizes, design details, sales order) come back empty, and the
 * filters the general list cannot apply are switched off.
 */
export function PartialNote({ what = 'agent, order type, pixel size, design details and sales order' }) {
  return (
    <div className="avx-partial" role="note">
      <b>Limited data.</b> Printshop does not yet give the Design Studio this view's own list, so {what} show “—” here
      and sort, format, LMS and PO filters are off. The files and counts are real. Size, resolution and transparency are read from the file when you open it.
    </div>
  );
}
