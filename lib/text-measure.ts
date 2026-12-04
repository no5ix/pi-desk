/**
 * Text metrics for the widths a panel measures for itself.
 *
 * A panel that is as wide as its longest row cannot guess that width: a name is a string in a
 * face, and the box it needs depends on the face and the string and on nothing else. Asking the
 * page is not stable — these panels are `transform`ed as they pop in, and the same 37-character
 * name measured 209px in one frame and 212px in the next, so a panel measured in the page is a
 * panel that moves while it animates (and a panel 3px short of its own row is a panel whose name
 * wraps). Canvas text metrics price the string in a face with no layout at all.
 *
 * The face is read off a probe element the owner wears the rows' face with (`font-size` and
 * `font-family` are all that is asked of it), so the measurement is the row's face by
 * construction, not by a constant kept in sync with a stylesheet.
 */

/**
 * The 2D context the widths are measured with. Text metrics need no layout: the string is priced
 * in a face, not in a box, which is what makes a panel's width depend on the labels alone.
 * One context per page, no component state.
 */
let measureCanvas: CanvasRenderingContext2D | null | undefined;
export function measureContext(): CanvasRenderingContext2D | null {
  if (measureCanvas === undefined) {
    measureCanvas = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  }
  return measureCanvas;
}

/**
 * Measure one string in the face the probe is currently wearing (the rows' mono at the rows'
 * size, a count tag's UI face at the micro size, a project list's UI face at its caption size).
 * Falls back to a layout measurement when the text-metrics API is unavailable.
 */
export function measureFace(ctx: CanvasRenderingContext2D | null, probe: HTMLElement, text: string): number {
  const cs = getComputedStyle(probe);
  if (!ctx) {
    probe.textContent = text;
    return probe.getBoundingClientRect().width;
  }
  ctx.font = `${cs.fontSize} ${cs.fontFamily}`;
  try {
    ctx.letterSpacing = cs.letterSpacing === "normal" ? "0px" : cs.letterSpacing;
  } catch {
    // Not every engine can set it; the rows ask for `normal`, which is the default.
  }
  return ctx.measureText(text).width;
}
