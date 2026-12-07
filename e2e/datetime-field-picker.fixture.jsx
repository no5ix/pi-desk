import { createRoot } from "react-dom/client";
import { useState } from "react";
import { suppressCalendarOnTimeSegment, classifyPress, measureField } from "@/lib/datetime-input";

/**
 * The fixture for `e2e/datetime-field-picker.mjs`: the app's own `datetime-local` row — the
 * Scheduled editor's `scheduled-input` markup and handler shape, in the app's own stylesheet —
 * with the shipped module's measurement exposed to the harness, so the presses are placed at the
 * boundary the shipped code itself measures.
 */
function App() {
  const [value, setValue] = useState("2026-12-07T12:30");
  if (typeof window !== "undefined") {
    window.__datetime = { measureField, classifyPress };
  }
  return (
    <div style={{ padding: 40 }}>
      <label className="scheduled-inline">
        <span>Date and time</span>
        <input
          id="field"
          className="scheduled-input"
          type="datetime-local"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onClick={suppressCalendarOnTimeSegment}
        />
      </label>
      <div id="value">{value}</div>
    </div>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
