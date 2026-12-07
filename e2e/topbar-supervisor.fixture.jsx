import { createRoot } from "react-dom/client";

/**
 * The conversation header's supervisor dot, laid out by the app's own sheet.
 *
 * The DOM mirrors `components/TopbarSupervisorSwitch.tsx` and the title block
 * `components/AppShell.tsx` renders — the dot first on the title's **own row** (`.app-topbar-title-line`),
 * then the title's text, then the project row — and the live-sync
 * dot `components/FileViewer.tsx` paints, inline styles and all, because that dot's colour is
 * what the user named: "the same as the live sync dot on the file header". The reference dot is
 * rendered from the same markup, so the comparison is between two elements on one page, not
 * between a measurement and a remembered hex.
 *
 * `?off=1` renders the switch's off state, `?pending=1` the state before the server has answered,
 * `?saving=1` a flip the server has not answered, `?failed=1` a flip that never reached it (rendered
 * with `aria-pressed="true"`, because that is the case that matters: the dot must not stay green).
 */
function readFlag(name) {
  return new URLSearchParams(window.location.search).has(name);
}

function App() {
  const off = readFlag("off");
  const pending = readFlag("pending");
  const saving = readFlag("saving");
  const failed = readFlag("failed");
  const compact = readFlag("compact");
  return (
    <>
      <div
        className="app-topbar"
        data-compact={compact ? "true" : undefined}
        style={{ display: "flex", alignItems: "center", padding: "0 9px", gap: 4 }}
      >
        <div className="app-topbar-title">
          <span className="app-topbar-title-line">
            <button
              type="button"
              className="app-topbar-supervisor"
              data-pending={pending ? "true" : undefined}
              data-saving={saving ? "true" : undefined}
              data-failed={failed ? "true" : undefined}
              aria-pressed={!off}
              aria-busy={saving ? true : undefined}
              aria-label="Supervisor"
              title={failed ? "The switch did not reach the app" : saving ? "Switching the supervisor" : off ? "Supervisor off" : "Supervisor on"}
            />
            <span title="Fix the parser">Fix the parser</span>
          </span>
          <span className="app-topbar-subtitle-row">
            {/* The project chip exactly as `components/TopbarProjectChip.tsx` renders it: the 13px
                folder glyph inside the button's 4px of horizontal padding, inside a row stepped in 4px.
                The glyph's left edge is the column the supervisor dot's ink is promised to stand on. */}
            <small className="app-topbar-project app-topbar-project--chip">
              <button type="button" className="app-topbar-project-hit">
                <svg data-role="project-glyph" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3.5h4l1.5 2H14V13H2z" fill="currentColor" /></svg>
                <span>pi-desk</span>
              </button>
            </small>
            <small className="app-topbar-branch"><span>feat/supervisor-dot</span></small>
          </span>
        </div>
        <div className="app-topbar-actions" style={{ marginLeft: "auto" }}>
          <button type="button" className="native-icon-button" style={{ width: 28, height: 28 }} aria-label="Actions" />
        </div>
      </div>

      {/* The file header's leading live-sync dot, exactly as the component paints it. */}
      <div className="file-viewer-toolbar" style={{ display: "flex", alignItems: "center" }}>
        <span
          className="file-viewer-live-indicator"
          data-role="live-reference"
          style={{ background: "var(--success)", boxShadow: "0 0 4px var(--success)" }}
        />
        <span className="file-viewer-path">native-theme.css</span>
      </div>

      {/* Two probes for the tokens the sheet paints with: a computed colour is compared with a
          computed colour, so the measurement never parses a token by hand. */}
      <span data-role="token-border" style={{ position: "absolute", width: 1, height: 1, opacity: 0, background: "var(--border)" }} />
      <span data-role="token-text-dim" style={{ position: "absolute", width: 1, height: 1, opacity: 0, background: "var(--text-dim)" }} />
      <span data-role="token-warning" style={{ position: "absolute", width: 1, height: 1, opacity: 0, background: "var(--warning)" }} />
    </>
  );
}

createRoot(document.getElementById("root")).render(<App />);
