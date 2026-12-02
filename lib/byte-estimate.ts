// A cheap, conservative byte measure for memory budgets.
//
// Three structures in the runtime process hold values for a long time and are sized in bytes:
// the event replay window (runtime/events.ts), the idempotency answer cache (runtime/host.ts) and
// the diagnostic report about both (runtime/host.ts). Each of them needs "roughly how many bytes
// is this value" on a hot path, and none of them may pay for the thing it measures:
// `JSON.stringify(payload)` allocates a full second copy of a 12 MB tool result on the single
// event loop that is also running every agent, which is worse than the retention it is trying to
// account for.
//
// So this walks the value and never allocates over it. The rules:
//
//   - **Strings are the bytes.** UTF-8 length for the wire (what the transport writes), V8's own
//     string representation for the heap (one byte per char for a latin1 string, two for the
//     two-byte strings a CJK or emoji transcript is made of). The retention estimate is the
//     larger of the two, so a budget spent on retention never under-states what the process holds.
//   - **A long string is measured by its head.** Scanning 40 MB per event is not a measurement, it
//     is a second workload. Strings over `STRING_WINDOW_CHARS` are scanned at the head and scaled
//     by what the window found, which is exact for the content that matters (an ASCII JSON blob,
//     a CJK transcript, a base64 image) and bounded in cost.
//   - **A deep value is measured by its front.** The node budget bounds the walk; when it stops
//     with items still pending, the total is scaled by the pending share, so a 200 000-item array
//     is not silently counted as its first 20 000 nodes.
//   - **The ceiling is not the point.** The old measure capped at 16 MiB, which made a 40 MB event
//     "16 MiB" and let the replay window's byte budget under-count by 24 MB per event. The cap is
//     now far above any real value, and the walk is bounded by the node budget instead.
//
// The numbers are an estimate, deliberately conservative, and always the same estimate for the
// same value: the replay window adds on publish and subtracts on trim, so consistency matters more
// than exactness. It is never used for a wire length, a security decision, or a size claim shown
// to a user as fact.

/** Nodes visited before the walk scales what it has seen. Bounds the cost, not the answer. */
export const BYTE_MEASURE_NODE_BUDGET = 20_000;
/** Far above any real value: a ceiling to stop runaway arithmetic, not a working limit. */
export const BYTE_MEASURE_BYTE_CAP = 1024 * 1024 * 1024;
/** Strings longer than this are measured at the head and scaled. */
export const BYTE_MEASURE_STRING_WINDOW = 4_096;
/** Per-object / per-array overhead: the hidden class, the map pointer, the elements backing store. */
const CONTAINER_OVERHEAD_BYTES = 40;
/** A slot in an array's or object's backing store. */
const SLOT_BYTES = 8;
/** A frame, a cache entry, a promise: the fixed shell around a measured value. */
export const ESTIMATE_ENVELOPE_BYTES = 64;

/**
 * UTF-8 byte length of a string, without allocating a Buffer.
 *
 * Surrogate pairs are counted as 4 bytes at the lead and 0 at the trail, which is what UTF-8 does
 * with a code point outside the BMP.
 */
export function utf8Length(value: string): number {
  const n = value.length;
  if (n <= BYTE_MEASURE_STRING_WINDOW) return utf8LengthRange(value, 0, n);
  const head = utf8LengthRange(value, 0, BYTE_MEASURE_STRING_WINDOW);
  return scaleWindow(head, BYTE_MEASURE_STRING_WINDOW, n);
}

function utf8LengthRange(value: string, from: number, to: number): number {
  let bytes = 0;
  for (let i = from; i < to; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // A lead surrogate is the whole 4-byte sequence; its trail contributes nothing of its own.
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * What V8 spends on this string: one byte per char while every char fits latin1, two once a char
 * needs the two-byte representation. A transcript with CJK in it is a two-byte string, and a
 * latin1-only transcript with one CJK character in it is a two-byte string too, so the test is
 * "any char over 0xff", not "how many are".
 */
export function v8StringBytes(value: string): number {
  const n = value.length;
  if (n === 0) return 0;
  const window = Math.min(n, BYTE_MEASURE_STRING_WINDOW);
  let wide = false;
  for (let i = 0; i < window; i += 1) {
    if (value.charCodeAt(i) > 0xff) {
      wide = true;
      break;
    }
  }
  if (n <= BYTE_MEASURE_STRING_WINDOW) return n * (wide ? 2 : 1);
  // A string longer than the window is charged the wide representation, whatever the window found.
  // The rest of the string may hold a CJK character, and one of them makes the whole string two-byte
  // on the heap, so the conservative direction is to assume it; over-counting a 40 MB ASCII string
  // by two is bounded and cheap, missing a CJK tail is not.
  //
  // This is deliberately not a density scale of the window's byte count: scaling the *length* by the
  // window's own length ratio squares the input (a 40 MB string answered as 859 GB, measured), which
  // turned every large frame over the replay ceiling and every large answer out of the idempotency
  // cache. The cost of one string is linear in that string, on both sides of the window.
  return n * 2;
}

/** The bytes a string costs, taking the larger of what the wire costs and what the heap costs. */
export function stringBytes(value: string): number {
  const v8 = v8StringBytes(value);
  const wire = utf8Length(value);
  return v8 >= wire ? v8 : wire;
}

function scaleWindow(found: number, window: number, total: number): number {
  if (window <= 0 || total <= window) return found;
  return Math.ceil((found / window) * total);
}

export interface ByteMeasureOptions {
  nodeBudget?: number;
  byteCap?: number;
}

/**
 * Estimated bytes of a JSON-ish value: strings, keys, numbers, booleans, null, nested objects and
 * arrays. Functions, symbols and undefined cost their envelope only. A cycle is bounded by the node
 * budget (visited values are tracked in a WeakSet when the value is an object, so a self-referential
 * registry is measured, not hung on).
 */
export function estimateValueBytes(value: unknown, options: ByteMeasureOptions = {}): number {
  const nodeBudget = options.nodeBudget ?? BYTE_MEASURE_NODE_BUDGET;
  const byteCap = options.byteCap ?? BYTE_MEASURE_BYTE_CAP;
  if (typeof value === "string") return stringBytes(value);
  if (typeof value === "number" || typeof value === "boolean") return 8;
  if (value === null || value === undefined) return 0;
  if (typeof value !== "object") return 0;

  // Two accumulators, because the walk's sampling scales one of them and must not scale the other.
  //
  // `exact` is what the walk knows for certain: the charges for the root it opened. A container's
  // slot count is complete the moment it is visited - the members are known, only their contents
  // are not - so scaling that number by "how much of the tree I had left to open" multiplies a
  // finished fact by the tree's size.
  //
  // `sampled` is the cost of the nodes the walk opened past the root, and `sampledNodes` counts
  // them. When the node budget stops the walk with items still queued, the honest inference is the
  // average cost of an item the walk did open, times the queue. That is a sample of *items*, which
  // is what the queue holds.
  //
  // Measured, on a 500 000-element array of small objects (20 MB of content, ~45 MB of real heap):
  // scaling every accumulator answered 120 MB; averaging per visited node of every kind answered
  // 12 MB, under the content, because container nodes dilute the average of a leaf. This answers
  // 64 MB. Over-counting is allowed here - it is a bound, and the safe direction - and under-counting
  // is the failure that turns a byte budget into a lie.
  let exact = 0;
  let sampled = 0;
  let sampledNodes = 0;
  let nodes = 0;
  let pending = 0;
  const stack: unknown[] = [value];
  const seen = new WeakSet<object>();
  seen.add(value as object);
  while (stack.length > 0 && nodes < nodeBudget && exact + sampled < byteCap) {
    const item = stack.pop();
    nodes += 1;
    // The root's charge is a fact; every charge after it is one draw from the sample.
    const into = nodes === 1 ? (bucket: number) => { exact += bucket; } : (bucket: number) => { sampled += bucket; sampledNodes += 1; };
    if (typeof item === "string") {
      into(stringBytes(item));
    } else if (typeof item === "number" || typeof item === "boolean") {
      into(8);
    } else if (Array.isArray(item)) {
      into(CONTAINER_OVERHEAD_BYTES + item.length * SLOT_BYTES);
      for (const entry of item) stack.push(entry);
      pending += item.length;
    } else if (item && typeof item === "object") {
      const fields = item as Record<string, unknown>;
      let bucket = CONTAINER_OVERHEAD_BYTES;
      for (const key in fields) {
        bucket += stringBytes(key) + SLOT_BYTES;
        const next = fields[key];
        if (next && typeof next === "object" && !seen.has(next as object)) {
          seen.add(next as object);
          stack.push(next);
          pending += 1;
        } else if (typeof next !== "object") {
          stack.push(next);
          pending += 1;
        }
      }
      into(bucket);
    }
    pending = Math.max(0, pending - 1);
  }
  // The queue the walk never opened, priced at the average of the items it did.
  const bytes = exact + sampled + (pending > 0 && sampledNodes > 0
    ? Math.ceil((sampled / sampledNodes) * pending)
    : 0);
  return Math.min(bytes, byteCap);
}

/** A measured value plus the envelope it sits in (a map entry, a frame, a promise). */
export function estimateEntryBytes(value: unknown, options: ByteMeasureOptions = {}): number {
  return estimateValueBytes(value, options) + ESTIMATE_ENVELOPE_BYTES;
}

/** UTF-8 bytes of a string's *serialized* JSON form, head-scaled for long strings. */
export function estimateJsonStringBytes(text: string): number {
  if (text.length === 0) return 2;
  const window = Math.min(text.length, BYTE_MEASURE_STRING_WINDOW);
  const base = utf8LengthRange(text, 0, window);
  const quotesAndEscapes = window + 2;
  return scaleWindow(base + quotesAndEscapes, window, text.length);
}
