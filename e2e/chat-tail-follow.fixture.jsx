import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createTailFollowScheduler, syncChatTailToBottom } from "../lib/chat-tail-follow.ts";
import { getLiveFollowAttached } from "../lib/chat-lazy-load.ts";

function Fixture() {
  const scrollRef = useRef(null);
  const contentRef = useRef(null);
  const spacerRef = useRef(null);
  const composerRef = useRef(null);
  const attachedRef = useRef(true);
  const previousTopRef = useRef(0);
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
  // The run rechecks attachment at frame time, exactly like the production hook
  // (mounted + generation gate the staleness; the tail write is gated on the
  // live attached state), and a successful write advances the previous-top
  // baseline so the next scroll event can tell the reader's hand from layout.
  useLayoutEffect(() => {
    if (!mountedRef.current) return;
    schedulerRef.current.schedule(
      generationRef.current,
      token => mountedRef.current && token === generationRef.current,
      () => {
        const container = scrollRef.current;
        if (syncChatTailToBottom(container, attachedRef.current)) {
          previousTopRef.current = container.scrollTop;
        }
      },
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
      if (syncChatTailToBottom(container, attachedRef.current)) {
        previousTopRef.current = container.scrollTop;
      }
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
      // The browser dispatches a scroll event at a later frame boundary than
      // the write that queued it. A gap-only rule measures an unmoved tail
      // viewport against a document that has since grown and reads it as a
      // detach - and every tail sync is gated on attached, so the follow dies
      // for the rest of the session. The production rule (hooks/useAgentSession
      // handleScrollPositionChange) reads movement, not just the gap: only an
      // upward hand move detaches; an unmoved viewport keeps its state, and a
      // viewport at the tail is attached.
      const wasAttached = attachedRef.current;
      attachedRef.current = getLiveFollowAttached(
        wasAttached,
        previousTopRef.current,
        container.scrollTop,
        container.clientHeight,
        container.scrollHeight,
      );
      previousTopRef.current = container.scrollTop;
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
