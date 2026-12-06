'use client';
import Link from 'next/link';
import { useSession } from '@/lib/session';
import { Icon, toneOf } from './Icon';

export const OPD_MINOR_OT_URL = 'https://gensurgeryunit6-png.github.io/minor-ot-manager/mobile2.html?v=18';
export type Tile = { href: string; label: string; icon: string; perm?: string; external?: boolean; badge?: number };

export const CLINICAL: Tile[] = [
  { href: '/my-work/', label: 'My work today', icon: 'myWork' },
  { href: '/wards/', label: 'Inpatient dashboard', icon: 'bed' },
  { href: '/admit/', label: 'Admit patient', icon: 'addUser', perm: 'ipd.admit' },
  { href: '/opd/', label: 'OPD', icon: 'opd' },
  { href: '/patients/?new=1', label: 'New patient', icon: 'newPatient', perm: 'patient.write' },
  { href: '/census/', label: 'Inpatient census', icon: 'census' },
  { href: '/rounds/', label: 'Ward rounds', icon: 'rounds' },
  { href: '/allocation/', label: 'Allocation', icon: 'allocation', perm: 'work.allocate' },
  { href: '/lab-check/', label: 'Reports to check', icon: 'labs', perm: 'round.write' },
  { href: '/ai-drafts/', label: 'AI drafts', icon: 'ai' },
  { href: '/verify/', label: 'Review rounds', icon: 'verify', perm: 'round.verify' },
  { href: '/tasks/', label: 'Tasks', icon: 'tasks' },
  { href: '/patients/', label: 'Patient search', icon: 'patients' },
];
export const THEATRE: Tile[] = [
  { href: '/waiting/?s=major', label: 'Major OT waiting list', icon: 'waiting' },
  { href: '/ot/', label: 'OT list generator', icon: 'otList' },
  { href: '/minor/', label: 'Minor OT register', icon: 'minor' },
  { href: '/endoscopy/', label: 'Endoscopy planner', icon: 'scope' },
  { href: '/preop/', label: 'Pre-op work-up', icon: 'preop' },
  { href: '/waiting/', label: 'All waiting lists', icon: 'waiting' },
  { href: '/ot/?s=minor', label: 'Minor OT lists', icon: 'minor' },
  { href: '/ot/?s=usg', label: 'USG', icon: 'usg' },
  { href: OPD_MINOR_OT_URL, label: 'OPD minor OT', icon: 'minor', external: true },
];

/** Grid of module tiles, filtered by the user's permissions. */
export function Launcher({ tiles }: { tiles: Tile[] }) {
  const s = useSession();
  return (
    <div className="launcher">
      {tiles.filter((t) => !t.perm || s.can(t.perm)).map((t) => t.external ? (
        <a key={t.label} href={t.href} target="_blank" rel="noopener" className="tile">
          <span className="tile-icon" data-tone={toneOf(t.icon)}><Icon name={t.icon} size={28} /></span>
          <span className="tile-label">{t.label}</span>
        </a>
      ) : (
        <Link key={t.label} href={t.href} className="tile">
          {!!t.badge && <span className="tile-badge">{t.badge}</span>}
          <span className="tile-icon" data-tone={toneOf(t.icon)}><Icon name={t.icon} size={28} /></span>
          <span className="tile-label">{t.label}</span>
        </Link>
      ))}
    </div>
  );
}
