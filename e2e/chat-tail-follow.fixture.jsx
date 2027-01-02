import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createTailFollowScheduler, syncChatTailToBottom } from "../lib/chat-tail-follow.ts";

function Fixture() {
  const scrollRef = useRef(null);
  const contentRef = useRef(null);
  const spacerRef = useRef(null);
  const composerRef = useRef(null);
  const attachedRef = useRef(true);
  const mountedRef = useRef(false);
  const generationRef = useRef(1);
  const schedulerRef = useRef(null);
  if (!schedulerRef.current) {
    schedulerRef.current = createTailFollowScheduler(
      callback => requestAnimationFrame(callback),
      frame => cancelAnimationFrame(frame),
    );
  }
  const [rows, setRows] = useState(() => Array.from({ length: 18 }, (_, i) => i));
  const [composerHeight, setComposerHeight] = useState(76);
  const [session, setSession] = useState("session-a");

  const streamAndResize = (count, height) => {
    setRows(current => [...current, ...Array.from({ length: count }, (_, i) => current.length + i)]);
    setComposerHeight(height);
  };
  const switchSession = () => {
    generationRef.current += 1;
    schedulerRef.current.cancel();
    setSession(current => current === "session-a" ? "session-b" : "session-a");
    setRows(Array.from({ length: 18 }, (_, i) => i));
  };

  // Schedule against committed DOM, not the pre-commit scrollHeight observed
  // synchronously by the event handler. React may batch row and composer state;
  // a frame requested before that commit can only land on the previous maximum.
  useLayoutEffect(() => {
    if (!mountedRef.current) return;
    schedulerRef.current.schedule(
      generationRef.current,
      token => mountedRef.current && token === generationRef.current && attachedRef.current,
      () => syncChatTailToBottom(scrollRef.current, attachedRef.current),
    );
  }, [rows, composerHeight, session]);

  useEffect(() => {
    const container = scrollRef.current;
    const content = contentRef.current;
    const composer = composerRef.current;
    const spacer = spacerRef.current;
    if (!container || !content || !composer || !spacer) return undefined;
    let disposed = false;
    mountedRef.current = true;
    const syncTail = () => {
      if (disposed) return;
      syncChatTailToBottom(container, attachedRef.current);
    };
    const composerObserver = new ResizeObserver(() => {
      // contentRect excludes the composer's padding and border. The spacer must
      // reserve the same border-box height that actually covers the transcript.
      const height = composer.getBoundingClientRect().height;
      spacer.style.height = `${Math.ceil(height + 28)}px`;
      // The spacer write changes transcript geometry after this observer's
      // measurement. Reconcile on the next frame, once that layout has landed.
      requestAnimationFrame(syncTail);
    });
    const contentObserver = new ResizeObserver(syncTail);
    const onScroll = () => {
      const gap = container.scrollHeight - container.clientHeight - container.scrollTop;
      attachedRef.current = gap <= 24;
      if (!attachedRef.current) schedulerRef.current.cancel();
    };
    const onFixtureResize = event => streamAndResize(event.detail.count, event.detail.height);
    const onFixtureSwitch = () => switchSession();
    composerObserver.observe(composer);
    contentObserver.observe(content);
    container.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("fixture-stream-resize", onFixtureResize);
    window.addEventListener("fixture-switch-session", onFixtureSwitch);
    spacer.style.height = `${Math.ceil(composer.getBoundingClientRect().height + 28)}px`;
    requestAnimationFrame(syncTail);
    // The browser test must not dispatch resize events until every observer and
    // listener is installed; React effects otherwise leave a small startup race.
    window.__fixture.ready = true;
    return () => {
      window.__fixture.ready = false;
      disposed = true;
      mountedRef.current = false;
      schedulerRef.current.cancel();
      composerObserver.disconnect();
      contentObserver.disconnect();
      container.removeEventListener("scroll", onScroll);
      window.removeEventListener("fixture-stream-resize", onFixtureResize);
      window.removeEventListener("fixture-switch-session", onFixtureSwitch);
    };
  }, []);

  return <main data-session={session}>
    <div ref={scrollRef} className="transcript" data-testid="transcript">
      <div ref={contentRef} className="transcript-content">
        {rows.map(row => <div className="message" data-row={row} key={row}>Streaming message {row}</div>)}
        <div ref={spacerRef} className="composer-spacer" />
      </div>
    </div>
    <div ref={composerRef} className="composer" style={{ height: composerHeight }}>
      <div>Composer — height {composerHeight}px</div>
      <button onClick={() => streamAndResize(4, 180)}>Stream + resize</button>
      <button onClick={switchSession}>Switch session</button>
    </div>
  </main>;
}

const root = createRoot(document.getElementById("root"));
root.render(<Fixture />);
window.__fixture = {
  streamAndResize: (count, height) => window.dispatchEvent(new CustomEvent("fixture-stream-resize", { detail: { count, height } })),
  switchSession: () => window.dispatchEvent(new Event("fixture-switch-session")),
  unmount: () => root.unmount(),
};
