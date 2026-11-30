/**
 * A running git operation, written the way the app says "this is underway".
 *
 * The Git panel's status row names the operation the user just pressed, and most
 * of those labels are menu labels reused as words about the repository: the row
 * said `Fetch its remote` and, a second after the press, read as a fact — the
 * report was that the bottom bar gave no sign the view was doing anything. The
 * row appends the ellipsis (**at render**, so a shared label stays usable as a
 * menu item) — and appends it **once**: a few translations are already sentences
 * that trail off (`gitPanel.fetchRunning` is "Fetching the remotes…" in `en`,
 * "正在拉取远端…" in `zh-CN`, "正在拉取遠端…" in `zh-TW`), and two ellipses in a
 * row is a typo.
 */
export function withRunningMark(label: string): string {
  const trimmed = label.trimEnd();
  if (trimmed.endsWith("…") || trimmed.endsWith("...")) return label;
  return `${trimmed}…`;
}
