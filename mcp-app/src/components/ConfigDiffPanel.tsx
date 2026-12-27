import React, { useState } from 'react';
import type { ConfigDraftDTO, ConfigDraftDiff } from '../types';

interface Props {
  draft: ConfigDraftDTO;
  diff: ConfigDraftDiff | null;
  busy: boolean;
  onSavePatch: (patch: { title?: string; payload?: ConfigDraftDTO['payload'] }) => Promise<void>;
}

function actionClass(action: string): string {
  if (action === 'CREATE') return 'badge badge-create';
  if (action === 'UPDATE') return 'badge badge-update';
  if (action === 'ATTACH') return 'badge badge-attach';
  return 'badge badge-unchanged';
}

export const ConfigDiffPanel: React.FC<Props> = ({ draft, diff, busy, onSavePatch }) => {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(draft.title);
  const [feeEdits, setFeeEdits] = useState<Record<string, string>>({});
  const [discountPctEdits, setDiscountPctEdits] = useState<Record<number, string>>({});
  const [allotmentEdit, setAllotmentEdit] = useState(
    draft.payload.orgDeal?.creditPolicyOverrides?.allotmentCredits ??
      draft.payload.plan?.creditPolicyDefaults?.allotmentCredits ??
      '',
  );

  const canEdit = draft.status === 'DRAFT' && !busy;

  const startEdit = () => {
    setTitle(draft.title);
    const fees: Record<string, string> = {};
    for (const f of draft.payload.plan?.feeDefaults ?? []) {
      fees[`plan:${f.sku}`] = (Number(f.amountCents) / 100).toFixed(2);
    }
    for (const f of draft.payload.orgDeal?.customFeeSchedules ?? []) {
      fees[`deal:${f.sku}`] = (Number(f.amountCents) / 100).toFixed(2);
    }
    setFeeEdits(fees);
    const discs: Record<number, string> = {};
    (draft.payload.orgDeal?.discounts ?? []).forEach((d, idx) => {
      if (d.percentBps != null) discs[idx] = (d.percentBps / 100).toString();
    });
    setDiscountPctEdits(discs);
    setAllotmentEdit(
      draft.payload.orgDeal?.creditPolicyOverrides?.allotmentCredits ??
        draft.payload.plan?.creditPolicyDefaults?.allotmentCredits ??
        '',
    );
    setEditing(true);
  };

  const saveEdits = async () => {
    const nextPayload = structuredClone(draft.payload);
    if (nextPayload.plan?.feeDefaults) {
      nextPayload.plan.feeDefaults = nextPayload.plan.feeDefaults.map((f) => {
        const edited = feeEdits[`plan:${f.sku}`];
        if (edited === undefined || Number.isNaN(Number(edited))) return f;
        return { ...f, amountCents: Math.max(0, Math.round(Number(edited) * 100)).toString() };
      });
    }
    if (nextPayload.orgDeal?.customFeeSchedules) {
      nextPayload.orgDeal.customFeeSchedules = nextPayload.orgDeal.customFeeSchedules.map((f) => {
        const edited = feeEdits[`deal:${f.sku}`];
        if (edited === undefined || Number.isNaN(Number(edited))) return f;
        return { ...f, amountCents: Math.max(0, Math.round(Number(edited) * 100)).toString() };
      });
    }
    if (nextPayload.orgDeal?.discounts) {
      nextPayload.orgDeal.discounts = nextPayload.orgDeal.discounts.map((d, idx) => {
        const edited = discountPctEdits[idx];
        if (edited === undefined || Number.isNaN(Number(edited))) return d;
        const bps = Math.min(10000, Math.max(1, Math.round(Number(edited) * 100)));
        return { ...d, percentBps: bps };
      });
    }
    if (allotmentEdit && /^\d+$/.test(allotmentEdit.trim())) {
      if (nextPayload.orgDeal) {
        nextPayload.orgDeal.creditPolicyOverrides = {
          ...(nextPayload.orgDeal.creditPolicyOverrides ?? {}),
          allotmentCredits: allotmentEdit.trim(),
        };
      } else if (nextPayload.plan) {
        nextPayload.plan.creditPolicyDefaults = {
          ...(nextPayload.plan.creditPolicyDefaults ?? {}),
          allotmentCredits: allotmentEdit.trim(),
        };
      }
    }
    await onSavePatch({ title: title.trim() || draft.title, payload: nextPayload });
    setEditing(false);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {draft.sourceSummary && (
        <div className="banner banner-info">
          <strong>Source / Order Notes:</strong> {draft.sourceSummary}
        </div>
      )}

      {diff?.warnings.map((w, i) => (
        <div key={i} className="banner banner-warn">
          {w}
        </div>
      ))}

      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <h3 className="card-title" style={{ margin: 0 }}>
            Proposed Changes ({diff?.items.length ?? 0})
          </h3>
          {canEdit && !editing && (
            <button type="button" className="btn btn-xs" onClick={startEdit}>
              Quick Edit
            </button>
          )}
          {editing && (
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="btn btn-xs" onClick={() => setEditing(false)}>
                Cancel
              </button>
              <button type="button" className="btn btn-xs btn-primary" disabled={busy} onClick={() => void saveEdits()}>
                Save Draft
              </button>
            </div>
          )}
        </div>

        {editing ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <label>
              <div className="subtitle" style={{ marginBottom: 3 }}>Draft Title</div>
              <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            {(draft.payload.plan?.creditPolicyDefaults || draft.payload.orgDeal?.creditPolicyOverrides || allotmentEdit) && (
              <label>
                <div className="subtitle" style={{ marginBottom: 3 }}>Credit Allotment (whole credits)</div>
                <input
                  className="input"
                  value={allotmentEdit}
                  onChange={(e) => setAllotmentEdit(e.target.value)}
                />
              </label>
            )}
            {Object.entries(feeEdits).map(([key, val]) => (
              <label key={key}>
                <div className="subtitle" style={{ marginBottom: 3 }}>Fee {key} ($)</div>
                <input
                  className="input"
                  type="number"
                  step="0.01"
                  value={val}
                  onChange={(e) => setFeeEdits((prev) => ({ ...prev, [key]: e.target.value }))}
                />
              </label>
            ))}
            {Object.entries(discountPctEdits).map(([idxStr, val]) => {
              const idx = Number(idxStr);
              const d = draft.payload.orgDeal?.discounts?.[idx];
              return (
                <label key={idxStr}>
                  <div className="subtitle" style={{ marginBottom: 3 }}>
                    Discount: {d?.name ?? d?.templateCode ?? `#${idx + 1}`} (%)
                  </div>
                  <input
                    className="input"
                    type="number"
                    step="0.25"
                    min="0.01"
                    max="100"
                    value={val}
                    onChange={(e) => setDiscountPctEdits((prev) => ({ ...prev, [idx]: e.target.value }))}
                  />
                </label>
              );
            })}
          </div>
        ) : (
          <div className="diff-list">
            {diff?.items.length ? (
              diff.items.map((item, idx) => (
                <div key={`${item.category}:${item.key}:${idx}`} className="diff-item">
                  <div className="diff-head">
                    <div>
                      <strong>{item.label}</strong>{' '}
                      <span className="subtitle">({item.category})</span>
                    </div>
                    <span className={actionClass(item.action)}>{item.action}</span>
                  </div>
                  {item.before && (
                    <pre className="diff-json">Before: {JSON.stringify(item.before, null, 2)}</pre>
                  )}
                  <pre className="diff-json">
                    {item.before ? 'After:  ' : ''}
                    {JSON.stringify(item.after, null, 2)}
                  </pre>
                </div>
              ))
            ) : (
              <div className="subtitle">No resource changes staged in this draft.</div>
            )}
          </div>
        )}
      </div>

      {diff && (
        <div className="card-muted" style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12 }}>
          <span><strong>{diff.counts.create}</strong> create</span>
          <span><strong>{diff.counts.update}</strong> update</span>
          <span><strong>{diff.counts.attach}</strong> attach</span>
          <span><strong>{diff.counts.unchanged}</strong> unchanged</span>
        </div>
      )}
    </div>
  );
};
