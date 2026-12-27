import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  App as McpHostApp,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { ConfigDraftDTO, StudioPayload } from './types';
import { ConfigDiffPanel } from './components/ConfigDiffPanel';
import { CalculatorPanel } from './components/CalculatorPanel';
import { ActionBar } from './components/ActionBar';

function extractPayload(result: { structuredContent?: unknown } | undefined): StudioPayload | null {
  const sc = result?.structuredContent;
  if (!sc || typeof sc !== 'object') return null;
  return sc as StudioPayload;
}

export const App: React.FC = () => {
  const appRef = useRef<McpHostApp | null>(null);
  const simTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [connected, setConnected] = useState(false);
  const [canMessage, setCanMessage] = useState(false);
  const [canUpdateContext, setCanUpdateContext] = useState(false);
  const [tab, setTab] = useState<'calc' | 'diff'>('calc');
  const [state, setState] = useState<StudioPayload>({
    activeDraft: null,
    diff: null,
    simulation: null,
    drafts: [],
  });
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [aiCredits, setAiCredits] = useState('0');
  const [aiOverageCredits, setAiOverageCredits] = useState('0');
  const [busy, setBusy] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const applyStudioState = (next: StudioPayload) => {
    setState(next);
    if (next.simulation) {
      setQuantities(next.simulation.meterQuantities ?? {});
      setAiCredits(next.simulation.aiCredits ?? '0');
      setAiOverageCredits(next.simulation.aiOverageCredits ?? '0');
    }
  };

  useEffect(() => {
    const app = new McpHostApp({ name: 'Token Service Pricing Studio', version: '1.0.0' }, {});
    appRef.current = app;

    app.ontoolinput = () => {
      setError(null);
    };
    app.ontoolresult = (result) => {
      const next = extractPayload(result);
      if (next) applyStudioState(next);
    };
    app.ontoolcancelled = () => {
      setBusy(false);
      setSimulating(false);
    };
    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    void app.connect().then(() => {
      const ctx = app.getHostContext();
      if (ctx?.theme) applyDocumentTheme(ctx.theme);
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
      const caps = app.getHostCapabilities();
      setCanMessage(Boolean(caps?.message));
      setCanUpdateContext(Boolean(caps?.updateModelContext));
      setConnected(true);
    });
  }, []);

  const draft = state.activeDraft;

  const meterSlugs = useMemo(() => {
    const list: Array<{ slug: string; name: string; unit: string }> = [];
    const seen = new Set<string>();
    for (const m of draft?.payload.meters ?? []) {
      seen.add(m.slug);
      list.push({ slug: m.slug, name: m.displayName, unit: m.unit });
    }
    for (const line of state.simulation?.lines ?? []) {
      if (line.kind !== 'METER') continue;
      const slug = line.sku.replace(/^meter:/, '');
      if (seen.has(slug)) continue;
      seen.add(slug);
      list.push({ slug, name: line.name, unit: line.unit });
    }
    return list;
  }, [draft, state.simulation]);

  const callAppTool = async (name: string, args: Record<string, unknown>): Promise<StudioPayload | null> => {
    const app = appRef.current;
    if (!app) return null;
    const res = await app.callServerTool({ name, arguments: args });
    if (res.isError) {
      const msg = res.content?.find((c) => c.type === 'text')?.text ?? 'Operation failed';
      throw new Error(msg);
    }
    return extractPayload(res);
  };

  const scheduleSimulation = (
    draftId: string,
    nextQty: Record<string, string>,
    nextAi: string,
    nextOverage: string,
  ) => {
    if (simTimerRef.current) clearTimeout(simTimerRef.current);
    setSimulating(true);
    simTimerRef.current = setTimeout(() => {
      void callAppTool('token_svc_app_simulate_config_draft', {
        draftId,
        meterQuantities: nextQty,
        aiCredits: nextAi,
        aiOverageCredits: nextOverage,
      })
        .then((next) => {
          if (next?.simulation) {
            setState((prev) => ({ ...prev, simulation: next.simulation }));
          }
          setError(null);
        })
        .catch((err) => setError(err instanceof Error ? err.message : String(err)))
        .finally(() => setSimulating(false));
    }, 220);
  };

  const handleLoadDraft = async (draftId: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await callAppTool('token_svc_app_load_draft', { draftId });
      if (next) applyStudioState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSavePatch = async (patch: { title?: string; payload?: ConfigDraftDTO['payload'] }) => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await callAppTool('token_svc_app_update_config_draft', {
        draftId: draft.id,
        expectedRevision: draft.revision,
        ...patch,
      });
      if (next) applyStudioState(next);
      setNotice('Draft saved & recalculated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApply = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await callAppTool('token_svc_app_apply_config_draft', {
        draftId: draft.id,
        expectedRevision: draft.revision,
      });
      if (next) applyStudioState(next);
      setNotice('Configuration applied live.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDiscard = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const next = await callAppTool('token_svc_app_discard_config_draft', { draftId: draft.id });
      if (next) applyStudioState(next);
      setNotice('Draft discarded.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSendFeedback = async (note: string) => {
    const app = appRef.current;
    if (!app || !draft) return;
    const summary = state.simulation
      ? ` (current sim: ${state.simulation.totals.monthlyNetUsd}/mo, ${state.simulation.totals.annualNetUsd}/yr)`
      : '';
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: `[Draft ${draft.id} v${draft.revision}] ${note}${summary}` }],
    });
    setNotice('Sent feedback to agent.');
  };

  const handleAttachSnapshot = async () => {
    const app = appRef.current;
    if (!app || !draft || !state.simulation) return;
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            draftId: draft.id,
            title: draft.title,
            revision: draft.revision,
            totals: state.simulation.totals,
            meterQuantities: quantities,
            aiCredits,
            aiOverageCredits,
          }),
          _meta: {
            'com.google.antigravity/ui': {
              label: `Pricing Snapshot: ${draft.title}`,
              description: `${state.simulation.totals.monthlyNetUsd}/mo · ${state.simulation.totals.annualNetUsd}/yr`,
            },
          },
        },
      ],
    });
    setNotice('Snapshot attached to your next message.');
  };

  return (
    <div className="studio">
      <header className="header">
        <div className="title-group">
          <div className="title-row">
            <h1 className="title">{draft ? draft.title : 'Pricing Studio'}</h1>
            {draft && (
              <span
                className={`badge ${
                  draft.status === 'APPLIED'
                    ? 'badge-applied'
                    : draft.status === 'DISCARDED'
                      ? 'badge-discarded'
                      : 'badge-draft'
                }`}
              >
                {draft.status}
              </span>
            )}
            {draft && <span className="badge badge-unchanged">{draft.kind === 'ORG_DEAL' ? 'Client Deal' : 'Platform Setup'}</span>}
          </div>
          <div className="subtitle">
            {draft
              ? `Revision v${draft.revision}${draft.orgId ? ` · Org ${draft.orgId.slice(0, 8)}` : ''}`
              : connected
                ? 'Select a draft or ask the agent to stage a setup or sales order.'
                : 'Connecting to host…'}
          </div>
        </div>
        {state.drafts.length > 0 && (
          <select
            className="select"
            style={{ width: 'auto', maxWidth: 260 }}
            value={draft?.id ?? ''}
            onChange={(e) => {
              if (e.target.value) void handleLoadDraft(e.target.value);
            }}
          >
            {!draft && <option value="">Choose a draft…</option>}
            {state.drafts.map((d) => (
              <option key={d.id} value={d.id}>
                [{d.status}] {d.title}
              </option>
            ))}
          </select>
        )}
      </header>

      {draft && (
        <nav className="tabs">
          <button type="button" className={`tab ${tab === 'calc' ? 'active' : ''}`} onClick={() => setTab('calc')}>
            Pricing Calculator
          </button>
          <button type="button" className={`tab ${tab === 'diff' ? 'active' : ''}`} onClick={() => setTab('diff')}>
            Config & Diff ({state.diff?.items.length ?? 0})
          </button>
        </nav>
      )}

      <main className="main">
        {error && <div className="banner banner-error">{error}</div>}
        {notice && <div className="banner banner-success">{notice}</div>}

        {draft?.status === 'APPLIED' && (state.appliedReceipt ?? draft.appliedSummary) && (
          <div className="card">
            <h3 className="card-title" style={{ color: 'var(--fg-success)' }}>Applied Receipt</h3>
            <pre className="diff-json">
              {JSON.stringify(state.appliedReceipt ?? draft.appliedSummary, null, 2)}
            </pre>
          </div>
        )}

        {!draft ? (
          <div className="card empty">
            <p><strong>No active configuration draft yet.</strong></p>
            <p className="subtitle">
              Paste a sales order or describe your pricing tiers, fees, and discounts in chat — the agent will stage a draft here so you can inspect the diff and test the calculator before applying live.
            </p>
          </div>
        ) : tab === 'calc' ? (
          <CalculatorPanel
            simulation={state.simulation}
            simulating={simulating}
            meterSlugs={meterSlugs}
            quantities={quantities}
            aiCredits={aiCredits}
            aiOverageCredits={aiOverageCredits}
            onChangeQuantity={(slug, val) => {
              const next = { ...quantities, [slug]: val };
              setQuantities(next);
              scheduleSimulation(draft.id, next, aiCredits, aiOverageCredits);
            }}
            onChangeAiCredits={(val) => {
              setAiCredits(val);
              scheduleSimulation(draft.id, quantities, val, aiOverageCredits);
            }}
            onChangeAiOverageCredits={(val) => {
              setAiOverageCredits(val);
              scheduleSimulation(draft.id, quantities, aiCredits, val);
            }}
          />
        ) : (
          <ConfigDiffPanel draft={draft} diff={state.diff} busy={busy} onSavePatch={handleSavePatch} />
        )}
      </main>

      {draft && (
        <ActionBar
          draft={draft}
          simulation={state.simulation}
          busy={busy}
          canMessage={canMessage}
          canUpdateContext={canUpdateContext}
          onSendFeedback={handleSendFeedback}
          onAttachSnapshot={handleAttachSnapshot}
          onDiscard={handleDiscard}
          onApply={handleApply}
        />
      )}
    </div>
  );
};
