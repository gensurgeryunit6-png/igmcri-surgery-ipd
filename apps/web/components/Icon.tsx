// App icons: Lucide (ISC licence), tree-shaken so only these are shipped. Each icon has a colour family so
// tiles and menus are easy to tell apart at a glance: blue = OPD/patients, teal = ward, rose = OT,
// amber = tasks/checks, violet = AI, green = discharge, slate = admin.
import {
  Home, Search, User, Users, UserPlus, UserRound, BedDouble, ClipboardList, ClipboardCheck, ClipboardPlus, Scissors, Syringe,
  Microscope, Stethoscope, FileText, FileCheck2, FileSignature, ChevronLeft, Printer, LogOut, Download, Menu, Activity,
  ListTodo, CalendarClock, CalendarDays, Hospital, ScanLine, Sparkles, FlaskConical, ShieldCheck, Bell, BookOpen, CircleHelp,
  Settings, DatabaseBackup, UsersRound, HeartPulse, DoorOpen, CalendarCheck, Network, ListOrdered, Waves, type LucideIcon,
} from 'lucide-react';

type Tone = 'blue' | 'teal' | 'rose' | 'amber' | 'violet' | 'green' | 'slate';
const I: Record<string, [LucideIcon, Tone]> = {
  home: [Home, 'slate'], search: [Search, 'slate'], back: [ChevronLeft, 'slate'], more: [Menu, 'slate'], print: [Printer, 'slate'],
  logout: [LogOut, 'slate'], download: [Download, 'slate'], user: [UserRound, 'slate'], account: [User, 'slate'],
  // OPD and patients
  opd: [Hospital, 'blue'], patients: [Users, 'blue'], addUser: [UserPlus, 'blue'], newPatient: [UserPlus, 'blue'], search2: [Search, 'blue'],
  stetho: [Stethoscope, 'blue'],
  // Ward
  bed: [BedDouble, 'teal'], census: [ListOrdered, 'teal'], rounds: [ClipboardList, 'teal'], verify: [ClipboardCheck, 'teal'],
  myWork: [CalendarClock, 'teal'], allocation: [Network, 'teal'], vitals: [HeartPulse, 'teal'], homeRing: [Activity, 'teal'],
  // Checks and tasks
  tasks: [ListTodo, 'amber'], labs: [FlaskConical, 'amber'], reports: [FileText, 'amber'], preop: [ClipboardPlus, 'amber'],
  // OT
  ot: [Scissors, 'rose'], minor: [Syringe, 'rose'], scope: [Microscope, 'rose'], usg: [Waves, 'rose'], otList: [CalendarDays, 'rose'],
  waiting: [ListOrdered, 'rose'], scan: [ScanLine, 'rose'],
  // AI
  ai: [Sparkles, 'violet'],
  // Discharge
  discharge: [DoorOpen, 'green'], summary: [FileSignature, 'green'], followUp: [CalendarCheck, 'green'], done: [FileCheck2, 'green'],
  // Admin
  team: [UsersRound, 'slate'], settings: [Settings, 'slate'], backup: [DatabaseBackup, 'slate'], bell: [Bell, 'slate'],
  protocols: [BookOpen, 'slate'], help: [CircleHelp, 'slate'], duty: [ShieldCheck, 'slate'], leave: [CalendarDays, 'slate'],
};

export const toneOf = (name: string): Tone => I[name]?.[1] ?? 'teal';

export function Icon({ name, size = 24, color = 'currentColor' }: { name: string; size?: number; color?: string }) {
  const C = I[name]?.[0] ?? FileText;
  return <C size={size} color={color} strokeWidth={1.9} aria-hidden="true" />;
}

/** Icon on a soft coloured rounded square, coloured by its family. */
export function IconChip({ name, size = 24, box = 48 }: { name: string; size?: number; box?: number }) {
  return <span className="tile-icon" data-tone={toneOf(name)} style={{ width: box, height: box, flexShrink: 0 }}><Icon name={name} size={size} /></span>;
}

/** The unit's logo mark (navy tile, teal ring, scalpel). */
export function Logo({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" aria-hidden="true" style={{ flexShrink: 0, borderRadius: size * 0.22 }}>
      <rect width="512" height="512" rx="112" fill="#0d2546" stroke="#2a4f80" strokeWidth="16" />
      <circle cx="256" cy="256" r="168" fill="none" stroke="#14a3a1" strokeWidth="40" />
      {size >= 48 && <path d="M140 300c36 24 76 20 104-8M270 280c28-28 70-34 106-12" fill="none" stroke="#9fd9d6" strokeWidth="14" strokeDasharray="20 16" strokeLinecap="round" />}
      <path d="M166 346L322 190" stroke="#fff" strokeWidth="42" strokeLinecap="round" />
      <path d="M306 206l70-70c22 9 26 38 6 56l-56 34z" fill="#fff" />
    </svg>
  );
}
