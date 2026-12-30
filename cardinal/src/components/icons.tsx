import React from 'react';

type IconProps = { className?: string };

export const IconFolder16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M2.5 5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.3 1.5h4A1.5 1.5 0 0 1 13.5 6.5v5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V5z" />
  </svg>
);

export const IconFolderAlt16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.3 1.5h5.1A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
  </svg>
);

export const IconFolder24 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
    <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H9l2 2.2h7.5A2.5 2.5 0 0 1 21 8.7v8.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11z" />
  </svg>
);

export const IconFile24 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
    <path d="M6.5 3.5h8l4 4V20a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5.5 20V5a1.5 1.5 0 0 1 1-1.5z" />
    <path d="M14 3.5v4h4" />
  </svg>
);

export const IconClose16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
  </svg>
);

export const IconPlus16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 3.5v9M3.5 8h9" />
  </svg>
);

export const IconGrid16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
    <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
    <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
    <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
  </svg>
);

export const IconStar16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 2.2l1.75 3.55 3.92.57-2.84 2.76.67 3.9L8 11.14 4.5 12.98l.67-3.9-2.84-2.76 3.92-.57L8 2.2z" />
  </svg>
);

export const IconStarSmall16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 2.5l1.6 3.3 3.6.5-2.6 2.5.6 3.6L8 10.7l-3.2 1.7.6-3.6-2.6-2.5 3.6-.5L8 2.5z" />
  </svg>
);

export const IconSearch16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="7" cy="7" r="4.5" />
    <path d="M10.5 10.5L13.5 13.5" />
  </svg>
);

export const IconRefresh16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M13 8a5 5 0 1 1-1.35-3.42" />
    <path d="M13 2.5V5h-2.5" />
  </svg>
);

export const IconChevronDown12 = ({ className = 'velo-chevron' }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 12 12" aria-hidden="true">
    <path d="M2.5 4.5L6 8l3.5-3.5" />
  </svg>
);

export const IconCheck16 = ({ className = 'velo-menu__check' }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3.5 8.5l3 3 6-7" />
  </svg>
);

export const IconTrash16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 4.5h10M6.2 4.5V3.3a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.2M4.5 4.5l.6 8a1.2 1.2 0 0 0 1.2 1.1h3.4a1.2 1.2 0 0 0 1.2-1.1l.6-8" />
  </svg>
);

export const IconShield16 = ({
  checked,
  className,
}: IconProps & { checked?: boolean }): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 2l5 2v4c0 3.2-2.2 5.3-5 6.2-2.8-.9-5-3-5-6.2V4l5-2z" />
    {checked ? <path d="M5.7 8.1l1.6 1.6 3.2-3.3" /> : null}
  </svg>
);

export const IconImage16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2.5" y="3" width="11" height="10" rx="1.8" />
    <circle cx="6" cy="6.4" r="1" />
    <path d="M13.5 10.5l-2.8-2.8-5.2 5.3" />
  </svg>
);

export const IconImage24 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <circle cx="8.5" cy="9.5" r="1.5" />
    <path d="M21 15l-4.5-4.5L6 20" />
  </svg>
);

export const IconEye16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4z" />
    <circle cx="8" cy="8" r="1.8" />
  </svg>
);

export const IconSidebar16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2" y="2.5" width="12" height="11" rx="2" />
    <path d="M10 2.5v11" />
  </svg>
);

export const IconCode16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" />
  </svg>
);

export const IconTerminal16 = ({ className }: IconProps): React.JSX.Element => (
  <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3.5 4.5L7 8l-3.5 3.5M8 11.5h4.5" />
  </svg>
);

export function VeloEmblem({
  className,
  bgId,
  vId,
}: {
  className: string;
  bgId: string;
  vId: string;
}): React.JSX.Element {
  return (
    <svg className={className} viewBox="0 0 40 40" aria-hidden="true">
      <defs>
        <linearGradient id={bgId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#2c3038" />
          <stop offset="55%" stopColor="#1c1e24" />
          <stop offset="100%" stopColor="#111216" />
        </linearGradient>
        <linearGradient id={vId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#c7cbd4" />
        </linearGradient>
      </defs>
      <rect
        x="1.5"
        y="1.5"
        width="37"
        height="37"
        rx="10"
        fill={`url(#${bgId})`}
        stroke="rgba(255,255,255,0.14)"
        strokeWidth="1"
      />
      <path
        d="M11.5 12.2L19.4 28.6L21.9 28.6L29.2 12.2L25.2 12.2L20.6 22.9L15.7 12.2Z"
        fill={`url(#${vId})`}
      />
      <circle cx="29.4" cy="27.4" r="2.6" fill="#ff5a36" />
    </svg>
  );
}
