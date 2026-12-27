import React, { useState } from 'react';
import type { ConfigDraftDTO, ConfigDraftSimulation } from '../types';

interface Props {
  draft: ConfigDraftDTO;
  simulation: ConfigDraftSimulation | null;
  busy: boolean;
  canMessage: boolean;
  canUpdateContext: boolean;
  onSendFeedback: (note: string) => Promise<void>;
  onAttachSnapshot: () => Promise<void>;
  onDiscard: () => Promise<void>;
  onApply: () => Promise<void>;
}

export const ActionBar: React.FC<Props> = ({
  draft,
  simulation,
  busy,
  canMessage,
  canUpdateContext,
  onSendFeedback,
  onAttachSnapshot,
  onDiscard,
  onApply,
}) => {
  const [note, setNote] = useState('');
  const [confirmAction, setConfirmAction] = useState<'apply' | 'discard' | null>(null);

  const isDraft = draft.status === 'DRAFT';

  const handleSend = async () => {
    const trimmed = note.trim();
    if (!trimmed) return;
    await onSendFeedback(trimmed);
    setNote('');
  };

  return (
    <div className="footer">
      {canMessage && (
        <div className="feedback-row">
          <input
            className="input"
            placeholder="Ask agent to adjust terms (e.g. 'change seats discount to 25%')…"
            value={note}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleSend();
            }}
          />
          <button type="button" className="btn" disabled={busy || !note.trim()} onClick={() => void handleSend()}>
            Send
          </button>
        </div>
      )}

      <div className="footer-group">
        {canUpdateContext && simulation && (
          <button type="button" className="btn" disabled={busy} onClick={() => void onAttachSnapshot()}>
            Attach Snapshot
          </button>
        )}

        {isDraft && confirmAction === 'discard' ? (
          <>
            <button type="button" className="btn" disabled={busy} onClick={() => setConfirmAction(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => {
                setConfirmAction(null);
                void onDiscard();
              }}
            >
              Confirm Discard
            </button>
          </>
        ) : (
          isDraft && (
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => setConfirmAction('discard')}>
              Discard
            </button>
          )
        )}

        {isDraft && confirmAction === 'apply' ? (
          <>
            <button type="button" className="btn" disabled={busy} onClick={() => setConfirmAction(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-success"
              disabled={busy}
              onClick={() => {
                setConfirmAction(null);
                void onApply();
              }}
            >
              Confirm Apply Live
            </button>
          </>
        ) : (
          isDraft && (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => setConfirmAction('apply')}>
              Approve & Apply
            </button>
          )
        )}
      </div>
    </div>
  );
};
