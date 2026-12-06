interface ArmariumMarkProps {
  className?: string;
}

/**
 * Minimal architectural cabinet emblem: three framed drawers,
 * with the middle pull highlighted to suggest an open compartment.
 */
export function ArmariumMark({ className = 'h-5 w-5' }: ArmariumMarkProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect
        x="2.5"
        y="2.5"
        width="19"
        height="19"
        rx="1"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <line x1="2.5" y1="8.83" x2="21.5" y2="8.83" stroke="currentColor" strokeWidth="1.25" />
      <line x1="2.5" y1="15.16" x2="21.5" y2="15.16" stroke="currentColor" strokeWidth="1.25" />
      <line x1="9.5" y1="5.65" x2="14.5" y2="5.65" stroke="currentColor" strokeWidth="1.4" />
      <line x1="8.5" y1="12" x2="15.5" y2="12" stroke="#8F3F27" strokeWidth="1.75" />
      <line x1="9.5" y1="18.35" x2="14.5" y2="18.35" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}
