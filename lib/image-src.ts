/**
 * The `src` an image element may carry.
 *
 * A markdown document writes `![]()` — an image with no target — and a streamed
 * image block can arrive before its bytes. React then hands the browser `src=""`,
 * which is a relative URL: the browser asks the **page** for it, and the app
 * downloads its own HTML into an `<img>` while React logs
 * "An empty string ("") was passed to the src attribute".
 *
 * `usableImageSrc` answers `null` for those, and React omits the attribute: the
 * element stays in the document (its alt text and layout are the reader's news),
 * and nothing is fetched.
 */
export function usableImageSrc(src: string | null | undefined): string | null {
  return src && src.trim() ? src : null;
}
