import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatInput } from '../components/ChatInput';
import { I18nProvider } from '../hooks/useI18n';

/**
 * A composer that can show each message band above the card on its own.
 *
 * The queued-message band (.composer-outbox-prepare) and the synced-device band
 * (.composer-device-copies-prepare) must be one and the same pill: the same outer
 * height when each is the only band, the same 18px inset, and the same -12px dock
 * into the composer card, at every viewport. One copy and one queued prompt, so
 * the 1-row pills are compared 1:1; window.__fixture.set({ queue, copies }) opens
 * and closes each band and e2e/composer-band-parity.mjs measures every state
 * (queue-only, copies-only, both) at desktop and phone widths.
 */
const NOW = Date.now();
const COPIES = [
  {
    deviceId: 'mac-e2e0002', label: 'mac', kind: 'desktop', browser: 'safari',
    value: 'a prompt typed on the MacBook', images: [], files: [], updatedAt: NOW,
    droppedImages: 0, droppedFiles: 0,
  },
];
window.__copiesOn = true;

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  if (!url.includes('/api/composer-copies')) return realFetch(input, init);
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method === 'GET') {
    const copies = window.__copiesOn ? COPIES : [];
    return new Response(JSON.stringify({ copies }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response(JSON.stringify({ ok: true, token: 'tok-e2e' }), { status: 200, headers: { 'content-type': 'application/json' } });
};

function Fixture() {
  const input = useRef(null);
  const [queue, setQueue] = useState([]);
  const set = ({ queue: queueOn = false, copies = window.__copiesOn }) => {
    window.__copiesOn = copies;
    setQueue(queueOn ? [{ id: 'q1', message: 'A queued prompt waiting above the composer' }] : []);
    // ChatInput re-reads the copies on visibilitychange (lib/composer-copies.ts): a real
    // event, not a fake timer, so the band opens through the same path as in the app.
    document.dispatchEvent(new Event('visibilitychange'));
  };
  window.__fixture = { set };
  return <I18nProvider><main style={{ maxWidth: 860, margin: 'auto', paddingTop: 120 }}>
    <div style={{ height: 160, padding: '0 32px', color: 'var(--text-dim)', fontSize: 14 }}>The conversation above the composer.</div>
    <ChatInput ref={input} draftKey="band-parity-e2e" isStreaming={false}
      onSend={() => {}} onAbort={() => {}}
      thinkingLevel="high" onThinkingLevelChange={() => {}} onToolPresetChange={() => {}} toolPreset="configured"
      model={{ provider: 'fixture', modelId: 'fixture-model' }} modelList={[{ id: 'fixture-model', name: 'Fixture model', provider: 'fixture' }]}
      queuedMessages={{ steering: [], followUp: [], pending: queue }}
      onQueuedMessageAction={async () => {}}
    />
  </main></I18nProvider>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
