/** Sentinel's mark: a shield with a keyhole - a gate, not a judge (EvaluatorIcon) or a delegated run. */
export function SentinelIcon({ size = 12, className, style, stroke = "currentColor" }: { size?: number; className?: string; style?: React.CSSProperties; stroke?: string }) {
  return (
    <svg className={className} style={style} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={stroke} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10z" />
      <circle cx="12" cy="10" r="2" />
      <path d="M12 12v3" />
    </svg>
  );
}
