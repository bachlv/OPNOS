/**
 * Ubiquiti/HomeLab-inspired Pixel-Dissolve Brand Mark (adapted from HomeLabBrandH, MIT).
 */
export function BrandMark({ size = 23 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className="text-ink-2"
      aria-label="OPNsense OS"
    >
      <path
        d="M5.2 4.6C5.2 3.94 5.74 3.4 6.4 3.4H13.4V7.1H9.1V16.9H14.3V9.8H18.2V19.4C18.2 20.06 17.66 20.6 17.0 20.6H6.4C5.74 20.6 5.2 20.06 5.2 19.4V4.6Z"
        fill="currentColor"
      />
      <rect x="14.4" y="7.1" width="2.1" height="2.1" rx="0.45" fill="currentColor" fillOpacity="0.82" />
      <rect x="17.0" y="6.8" width="1.8" height="1.8" rx="0.4" fill="currentColor" fillOpacity="0.68" />
      <rect x="15.1" y="4.5" width="1.7" height="1.7" rx="0.4" fill="currentColor" fillOpacity="0.54" />
      <rect x="17.7" y="4.5" width="1.45" height="1.45" rx="0.35" fill="currentColor" fillOpacity="0.4" />
      <rect x="19.6" y="6.0" width="1.25" height="1.25" rx="0.3" fill="currentColor" fillOpacity="0.28" />
      <rect x="17.1" y="2.6" width="1.2" height="1.2" rx="0.3" fill="currentColor" fillOpacity="0.2" />
    </svg>
  );
}
