import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatInput } from '../components/ChatInput';
import { I18nProvider } from '../hooks/useI18n';

/**
 * The composer's band, in the real page's geometry: the overlay pinned to the
 * viewport's bottom (`.chat-composer-overlay`, absolute inset-x-0 bottom-0) over a
 * transcript. State lands in the order the real page receives it: pi's `queue_update`
 * (steering grows) on one frame, the wrapper's queue snapshot (the row leaves the
 * tray) a frame or two later — so the harness drives those commits itself
 * (`__fixture.set`), the way two SSE frames do in `useAgentSession`.
 */
function Fixture() {
  const [streaming] = useState(true);
  const [queued, setQueued] = useState({ steering: [], followUp: [], pending: [] });
  window.__fixture = {
    set: (partial) => setQueued((current) => ({ ...current, ...partial })),
    get: () => queued,
  };
  const enqueue = (message) => setQueued((current) => ({
    ...current,
    pending: [...current.pending, { id: 'q' + (current.pending.length + 1) + '-' + Date.now(), message, images: [] }],
  }));
  return <I18nProvider><main style={{ position: 'relative', height: '100vh', overflow: 'hidden' }}>
    <div style={{ padding: '0 32px', color: 'var(--text-dim)', fontSize: 14 }}>
      Working on the current task…<br />The transcript rides below the pinned band.
    </div>
    <div className="chat-composer-overlay" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, zIndex: 20 }}>
      <ChatInput draftKey="queue-motion-fixture" isStreaming={streaming} onAbort={() => {}}
        onSend={(message) => enqueue(message)}
        onFollowUp={(message) => enqueue(message)}
        onSteer={() => {}}
        queuedMessages={queued}
        onQueuedMessageAction={async () => {}}
        thinkingLevel="high" onThinkingLevelChange={() => {}} onToolPresetChange={() => {}} toolPreset="configured"
        model={{ provider: 'fixture', modelId: 'fixture-model' }} modelList={[{ id: 'fixture-model', name: 'Fixture model', provider: 'fixture' }]}
      />
    </div>
  </main></I18nProvider>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
