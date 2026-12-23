import React, { useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatInput } from '../components/ChatInput';
import { I18nProvider } from '../hooks/useI18n';

/**
 * The composer's @ autocomplete against a fixed file index.
 *
 * The index comes from the server (GET /api/file-index), so the fixture
 * answers it itself: a nested tree, a folder with spaces, and an absolute
 * path under the root. Everything else about the composer is real.
 */
const FILES = [
  'src/app.ts',
  'src/nested/deep.ts',
  'my dir/notes.txt',
  'my dir/other.txt',
  '/Users/lynx/docs/file.txt',
];
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  if (!url.includes('/api/file-index')) {
    if (url.includes('/api/')) return new Response(JSON.stringify({ copies: [], ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    return realFetch(input, init);
  }
  return new Response(JSON.stringify({ files: FILES, truncated: false }), { status: 200, headers: { 'content-type': 'application/json' } });
};

function Fixture() {
  const input = useRef(null);
  return (
    <I18nProvider>
      <main style={{ maxWidth: 860, margin: 'auto', paddingTop: 120 }}>
        <ChatInput ref={input} draftKey="at-autocomplete-e2e" isStreaming={false} cwd="/project"
          onSend={() => {}} onAbort={() => {}} thinkingLevel="high" onThinkingLevelChange={() => {}}
          onToolPresetChange={() => {}} toolPreset="configured"
          model={{ provider: 'fixture', modelId: 'fixture-model' }}
          modelList={[{ id: 'fixture-model', name: 'Fixture model', provider: 'fixture' }]} />
      </main>
    </I18nProvider>
  );
}
createRoot(document.getElementById('root')).render(<Fixture />);
