import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ImagePreview.tsx", import.meta.url), "utf8");
const cssSource = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
// app/globals.css is upstream's and byte-identical; the overlay the user sees is the
// fork's override in app/native-theme.css, imported last.
const forkCss = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");

test("composer attachments open in the shared preview with a separate remove button", async () => {
  const inputSource = await readFile(new URL("./ComposerAttachments.tsx", import.meta.url), "utf8");
  assert.match(inputSource, /import \{ ImagePreview \} from "\.\/ImagePreview"/);
  assert.match(
    inputSource,
    /<ImagePreview key=\{image\.previewUrl\} src=\{image\.previewUrl\}>[\s\S]*?<img src=\{image\.previewUrl\}[\s\S]*?<\/ImagePreview>[\s\S]*?\{onRemove && \(\s*<button[\s\S]*?onClick=\{\(\) => onRemove\(index\)\}/,
  );
});

test("uses a native modal dialog and restores focus to its trigger", () => {
  assert.match(source, /useRef<HTMLDialogElement>\(null\)/);
  assert.match(source, /dialog\.showModal\(\)/);
  assert.match(source, /closeButtonRef\.current\?\.focus\(\{ preventScroll: true \}\)/);
  assert.match(source, /const trigger = triggerRef\.current[\s\S]*?trigger\?\.isConnected[\s\S]*?trigger\.focus\(\{ preventScroll: true \}\)/);
  assert.doesNotMatch(source, /createPortal/);
});

test("Escape closes image preview without reaching global shortcuts", () => {
  assert.match(
    source,
    /const closePreview = \(\) => \{[\s\S]*?dialogRef\.current\?\.open[\s\S]*?dialogRef\.current\.close\(\)[\s\S]*?setOpen\(false\)/,
  );
  assert.match(
    source,
    /event\.key !== "Escape"[\s\S]*?event\.preventDefault\(\)[\s\S]*?event\.stopPropagation\(\)[\s\S]*?closePreview\(\)/,
  );
  assert.match(
    source,
    /onCancel=\{\(event\) => \{[\s\S]*?event\.preventDefault\(\)[\s\S]*?event\.stopPropagation\(\)[\s\S]*?closePreview\(\)/,
  );
});

test("any click in the preview closes it unless it is the synthetic click after a swipe", () => {
  assert.match(source, /onClick=\{\(\) => \{[\s\S]*?if \(swipedRef\.current\)[\s\S]*?return;[\s\S]*?closePreview\(\)/);
  assert.match(source, /swipedRef\.current = true;[\s\S]*?setTimeout\(\(\) => \{ swipedRef\.current = false; \}, 0\)/);
});

test("keeps the preview and Pi-style close button inside mobile safe areas", () => {
  assert.match(
    cssSource,
    /\.image-preview-dialog \{[\s\S]*?env\(safe-area-inset-top\)[\s\S]*?env\(safe-area-inset-right\)[\s\S]*?env\(safe-area-inset-bottom\)[\s\S]*?env\(safe-area-inset-left\)/,
  );
  assert.match(
    cssSource,
    /\.image-preview-close \{[\s\S]*?top: max\(12px, env\(safe-area-inset-top\)\)[\s\S]*?right: max\(12px, env\(safe-area-inset-right\)\)[\s\S]*?border-radius: 6px[\s\S]*?background: var\(--bg-panel\)/,
  );
  assert.match(cssSource, /@media \(pointer: coarse\) \{[\s\S]*?\.image-preview-close \{[\s\S]*?width: 44px;[\s\S]*?height: 44px;/);
  assert.match(source, /<path d="M6 6l12 12M18 6 6 18" \/>/);
});

test("the overlay has no direction plates, and its two plates let the photo through", () => {
  // The ring is travelled by the hand (swipe, wheel, arrows) and counted by the pill.
  // The two 44px discs that used to mark the directions sat on the photo and over the
  // image's own tap-to-close area, so they were removed at the user's request.
  assert.doesNotMatch(source, /image-preview-swipe/, "the component draws no swipe buttons");
  assert.doesNotMatch(forkCss, /\.image-preview-swipe/, "and no rule styles them");
  assert.match(source, /onPointerDown=\{onPointerDown\}[\s\S]*?onPointerUp=\{onPointerUp\}/, "the gestures stay behind");
  assert.match(source, /if \(event\.key === "ArrowRight"\) \{[\s\S]*?step\(1\)/, "the arrow keys travel the ring");

  const close = forkCss.match(/\.image-preview-close \{[\s\S]*?\n\}/);
  assert.ok(close, "the fork overrides the close");
  assert.match(close[0], /border: 0;/, "no hairline: the box upstream drew reads as a form control on a photo");
  assert.match(close[0], /border-radius: 999px;/, "a circle, like every control that floats over the page");
  assert.match(close[0], /background-color: color-mix\(in srgb, var\(--surface\) 52%, transparent\);/,
    "a translucent plate at rest: the user opened the overlay to look at the photo");
  assert.match(close[0], /backdrop-filter: blur\(10px\);/, "with a blur, so its ink is readable on any photo");

  const count = forkCss.match(/\.image-preview-count \{[\s\S]*?\n\}/);
  assert.ok(count, "the count is the fork's too");
  assert.match(count[0], /background: color-mix\(in srgb, var\(--surface\) 52%, transparent\);/, "the same translucent plate");
  assert.match(count[0], /backdrop-filter: blur\(10px\);/, "and the same blur");

  // A hover closes the plate to the app's opaque base plus the tint: the failure the
  // hover pass pinned (a 5% wash over a black backdrop reading as "a bit transparent")
  // must not come back with the translucency.
  const hover = forkCss.match(/\.image-preview-close:hover \{[\s\S]*?\n\}/);
  assert.ok(hover, "the close keeps its hover rule");
  assert.match(hover[0], /background-color: var\(--surface\);/, "an opaque base under the tint");
  assert.match(hover[0], /background-image: linear-gradient\(var\(--bg-hover\), var\(--bg-hover\)\);/, "the tint laid over it");
});


test("image navigation is serialized and uses an animated three-image track", () => {
  assert.match(source, /isAnimatingRef\.current/);
  assert.match(source, /const finishTransition = useCallback/);
  assert.match(source, /onTransitionEnd=\{/);
  assert.match(source, /data-transitioning=\{transitionDirection !== 0\}/);
  assert.match(source, /setPointerCapture\(event\.pointerId\)/);
  assert.match(source, /!event\.isPrimary/);
  assert.match(source, /onLostPointerCapture=\{onPointerCancel\}/);
  assert.match(forkCss, /\.image-preview-track\[data-transitioning="true"\][\s\S]*?transition: transform 200ms/);
  assert.match(forkCss, /\.image-preview-track\[data-direction="1"\][\s\S]*?translate3d\(-66\.666667%/);
  assert.match(forkCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.image-preview-track[\s\S]*?transition-duration: 1ms/);
});


test("trackpad wheel gestures use momentum-aware gesture recognition instead of local timing heuristics", async () => {
  const gestureRuleSource = await readFile(new URL("../lib/image-preview-wheel-gestures.ts", import.meta.url), "utf8");
  assert.match(source, /import WheelGestures, \{ type WheelEventState \} from "wheel-gestures"/);
  assert.match(source, /WheelGestures\(\{[\s\S]*?preventWheelAction: "x"/);
  assert.match(source, /wheelGestures\.observe\(dialog\)/);
  assert.match(source, /wheelGestures\.on\("wheel", onWheelGesture\)/);
  // The recognition decision is one pure function, driven by the real
  // recognizer in lib/image-preview-wheel-gestures.test.mjs: the component
  // wires it, the helper carries the momentum contract.
  assert.match(source, /resolveWheelGestureStep\(state, wheelGestureRef\.current, WHEEL_STEP_PX\)/);
  assert.match(source, /const WHEEL_STEP_PX = 24/, "short trackpad flicks should respond without accumulating excessive travel");
  assert.match(gestureRuleSource, /state\.isStart \|\| state\.isMomentumCancel/);
  assert.match(gestureRuleSource, /!state\.isMomentumCancel/, "a momentum-cancel boundary must not count as a swipe");
  assert.match(gestureRuleSource, /state\.isStart \|\| state\.isMomentum \|\| state\.isEnding/, "turn on a strong first event, on recognized momentum, or at a momentum-free end");
  assert.match(gestureRuleSource, /Math\.abs\(movementX\) >= stepPx/, "a flick turns at its threshold");
  assert.match(gestureRuleSource, /Math\.abs\(movementX\) > Math\.abs\(movementY\)/, "a vertical stream turns no page");
  assert.match(gestureRuleSource, /state\.isEnding \? \{ fired: false \}/, "the record resets at the gesture's end");
  assert.match(source, /pendingWheelDirectionsRef\.current\.push\(direction\)/, "a recognized gesture during an animation is queued, not lost");
  assert.doesNotMatch(source, /WHEEL_GESTURE_END_MS|WHEEL_RESTART_MIN_PX|WHEEL_RESTART_FACTOR/);
});
