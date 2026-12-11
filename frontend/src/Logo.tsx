/** Payrail combination mark: three payroll lines, the live stream in copper. */
export function LogoMark({ size = 22 }: { size?: number }) {
  return (
    <svg className="logo-mark" viewBox="0 0 32 32" width={size} height={size} role="img" aria-label="Payrail">
      <title>Payrail</title>
      <rect className="logo-rail" x="5" y="7" width="22" height="3.4" rx="1" />
      <rect className="logo-live" x="5" y="14.3" width="16" height="3.4" rx="1" />
      <rect className="logo-rail" x="5" y="21.6" width="9" height="3.4" rx="1" />
    </svg>
  );
}

export function Logo() {
  return (
    <span className="logo">
      <LogoMark />
      <span className="logo-word">Payrail</span>
    </span>
  );
}
