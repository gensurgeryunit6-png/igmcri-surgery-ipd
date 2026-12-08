// App icons: Lucide (ISC licence), tree-shaken so only these are shipped. Each icon has a colour family so
// tiles and menus are easy to tell apart at a glance: blue = OPD/patients, teal = ward, rose = OT,
// amber = tasks/checks, violet = AI, green = discharge, slate = admin.
import {
  Home, Search, User, Users, UserPlus, UserRound, BedDouble, ClipboardList, ClipboardCheck, ClipboardPlus, Scissors, Syringe,
  Microscope, Stethoscope, FileText, FileCheck2, FileSignature, ChevronLeft, Printer, LogOut, Download, Menu, Activity,
  ListTodo, CalendarClock, CalendarDays, Hospital, ScanLine, Sparkles, FlaskConical, ShieldCheck, Bell, BookOpen, CircleHelp,
  Settings, DatabaseBackup, UsersRound, HeartPulse, DoorOpen, CalendarCheck, Network, ListOrdered, Waves, type LucideIcon,
} from 'lucide-react';
import { basePath } from '@/lib/supabase';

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

/** The unit's S6 logo (navy tile, S6 monogram with scalpel). */
export function Logo({ size = 36 }: { size?: number }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={`${basePath}/logo.png`} width={size} height={size} alt="" aria-hidden="true" style={{ flexShrink: 0, borderRadius: size * 0.22, display: 'block' }} />;
}
