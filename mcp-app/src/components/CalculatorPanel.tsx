import React, { useState } from 'react';
import type { ConfigDraftSimulation } from '../types';

interface Props {
  simulation: ConfigDraftSimulation | null;
  simulating: boolean;
  meterSlugs: Array<{ slug: string; name: string; unit: string }>;
  quantities: Record<string, string>;
  aiCredits: string;
  aiOverageCredits: string;
  onChangeQuantity: (slug: string, value: string) => void;
  onChangeAiCredits: (value: string) => void;
  onChangeAiOverageCredits: (value: string) => void;
}

export const CalculatorPanel: React.FC<Props> = ({
  simulation,
  simulating,
  meterSlugs,
  quantities,
  aiCredits,
  aiOverageCredits,
  onChangeQuantity,
  onChangeAiCredits,
  onChangeAiOverageCredits,
}) => {
  const [showBoundaries, setShowBoundaries] = useState(true);

  if (!simulation) {
    return <div className="card empty">No simulation available yet.</div>;
  }

  const t = simulation.totals;
  const hasOneTime = BigInt(t.oneTimeGrossCents || '0') > 0n;
  const hasDiscounts = BigInt(t.monthlyDiscountCents || '0') > 0n || BigInt(t.oneTimeDiscountCents || '0') > 0n;

  const multiplyQty = (slug: string, factor: number) => {
    const base = Number(quantities[slug] ?? '100') || 100;
    const next = factor === 0 ? 0 : Math.max(0, Math.round(base * factor * 100) / 100);
    onChangeQuantity(slug, String(next));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {simulation.warnings.map((w, i) => (
        <div key={i} className="banner banner-warn">
          {w}
        </div>
      ))}

      <div className="kpi-grid">
        <div className="kpi highlight">
          <div className="kpi-label">Monthly Net {simulating ? '· updating…' : ''}</div>
          <div className="kpi-value">{t.monthlyNetUsd}</div>
          <div className="kpi-sub">
            {hasDiscounts ? (
              <>
                Gross {t.monthlyGrossUsd} · <span className="savings">-{t.monthlyDiscountUsd}</span>
              </>
            ) : (
              `${simulation.currency} recurring`
            )}
          </div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Quarterly Net</div>
          <div className="kpi-value">{t.quarterlyNetUsd}</div>
          <div className="kpi-sub">
            {hasDiscounts ? (
              <>
                Gross {t.quarterlyGrossUsd} · <span className="savings">-{t.quarterlyDiscountUsd}</span>
              </>
            ) : (
              '3 × monthly'
            )}
          </div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Annual Net</div>
          <div className="kpi-value">{t.annualNetUsd}</div>
          <div className="kpi-sub">
            {hasDiscounts ? (
              <>
                Gross {t.annualGrossUsd} · <span className="savings">-{t.annualDiscountUsd}</span>
              </>
            ) : (
              '12 × monthly'
            )}
          </div>
        </div>
      </div>

      {hasOneTime && (
        <div className="card-muted" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span><strong>One-Time Setup / Onboarding Fees</strong> (excluded from recurring annualization)</span>
          <span className="num">
            <strong>{t.oneTimeNetUsd}</strong>
            {BigInt(t.oneTimeDiscountCents) > 0n && (
              <span className="savings"> (Gross {t.oneTimeGrossUsd}, -{t.oneTimeDiscountUsd})</span>
            )}
          </span>
        </div>
      )}

      <div className="card">
        <h3 className="card-title">Usage Simulation Inputs (Monthly)</h3>
        <div className="controls-grid">
          {meterSlugs.map((m) => (
            <div key={m.slug} className="control-box">
              <div className="control-label">
                <span>{m.name}</span>
                <span className="subtitle">{m.unit}</span>
              </div>
              <input
                className="input"
                type="number"
                min="0"
                step="any"
                value={quantities[m.slug] ?? '0'}
                onChange={(e) => onChangeQuantity(m.slug, e.target.value)}
              />
              <div className="quick-row">
                {[0, 0.5, 2, 5].map((f) => (
                  <button
                    key={f}
                    type="button"
                    className="btn btn-xs"
                    onClick={() => multiplyQty(m.slug, f)}
                  >
                    {f === 0 ? '0' : `${f}×`}
                  </button>
                ))}
              </div>
            </div>
          ))}
          {simulation.creditPegMicroCents && (
            <>
              <div className="control-box">
                <div className="control-label">
                  <span>AI Base Credits</span>
                  <span className="subtitle">credits</span>
                </div>
                <input
                  className="input"
                  type="number"
                  min="0"
                  step="1"
                  value={aiCredits}
                  onChange={(e) => onChangeAiCredits(e.target.value)}
                />
              </div>
              <div className="control-box">
                <div className="control-label">
                  <span>AI Overage Credits</span>
                  <span className="subtitle">credits</span>
                </div>
                <input
                  className="input"
                  type="number"
                  min="0"
                  step="1"
                  value={aiOverageCredits}
                  onChange={(e) => onChangeAiOverageCredits(e.target.value)}
                />
              </div>
            </>
          )}
        </div>
      </div>

      <div className="card">
        <h3 className="card-title">Gross → Discount → Net Line Items</h3>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Item</th>
                <th>Source</th>
                <th className="num">Qty</th>
                <th className="num">Gross / mo</th>
                <th className="num">Discount / mo</th>
                <th className="num">Net / mo</th>
                <th className="num">Annual Net</th>
              </tr>
            </thead>
            <tbody>
              {simulation.lines.map((line, i) => (
                <tr key={`${line.sku}:${i}`}>
                  <td>
                    <div><strong>{line.name}</strong></div>
                    <div className="subtitle mono">
                      {line.sku}
                      {line.featureKey ? ` · feature:${line.featureKey}` : ''}
                      {line.isOneTime ? ' · ONE_TIME' : ''}
                    </div>
                    {line.appliedDiscounts.map((ad, j) => (
                      <div key={j} className="savings" style={{ fontSize: 11 }}>
                        − {ad.name}: {ad.amountUsd}
                        {ad.bonusQuantityDecimal ? ` (+${ad.bonusQuantityDecimal} bonus)` : ''}
                      </div>
                    ))}
                  </td>
                  <td><span className="badge badge-unchanged">{line.source}</span></td>
                  <td className="num">{line.quantityDecimal} {line.unit}</td>
                  <td className="num">{line.monthlyGrossUsd}</td>
                  <td className="num savings">{BigInt(line.monthlyDiscountCents) > 0n ? `-${line.monthlyDiscountUsd}` : '—'}</td>
                  <td className="num"><strong>{line.monthlyNetUsd}</strong></td>
                  <td className="num">{line.annualNetUsd}</td>
                </tr>
              ))}
              {simulation.lines.length === 0 && (
                <tr>
                  <td colSpan={7} className="subtitle">No billable line items staged yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {simulation.discountBreakdown.length > 0 && (
        <div className="card">
          <h3 className="card-title">Applied Discounts Summary</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {simulation.discountBreakdown.map((d) => (
              <div key={d.orgDiscountId} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>
                  <strong>{d.name}</strong> <span className="subtitle">({d.discountType} · {d.scopeType})</span>
                  {d.capReached && <span className="badge badge-update" style={{ marginLeft: 6 }}>Cap Reached</span>}
                </span>
                <span className="savings num">-{d.totalDiscountUsd} / mo</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {simulation.boundaryScenarios.length > 0 && (
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: showBoundaries ? 10 : 0 }}>
            <h3 className="card-title" style={{ margin: 0 }}>Boundary & Tier Verification Matrix</h3>
            <button type="button" className="btn btn-xs" onClick={() => setShowBoundaries((v) => !v)}>
              {showBoundaries ? 'Hide' : 'Show'}
            </button>
          </div>
          {showBoundaries && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {simulation.boundaryScenarios.map((sc) => (
                <div key={sc.meterSlug}>
                  <div style={{ fontWeight: 600, marginBottom: 4 }}>
                    {sc.meterName} <span className="subtitle">({sc.pricingModel})</span>
                  </div>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Test Point</th>
                          <th className="num">Quantity</th>
                          <th className="num">Gross</th>
                          <th className="num">Discount</th>
                          <th className="num">Net</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sc.points.map((pt, i) => (
                          <tr key={i}>
                            <td>{pt.label}</td>
                            <td className="num">{pt.quantityDecimal} {sc.unit}</td>
                            <td className="num">{pt.grossUsd}</td>
                            <td className="num savings">{BigInt(pt.discountCents) > 0n ? `-${pt.discountUsd}` : '—'}</td>
                            <td className="num"><strong>{pt.netUsd}</strong></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
