'use client';
import { useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { WARD_BUTTONS, wardShort } from '@/lib/clinical';

export type WardFree = { id: string; code: string; name: string; kind: string; sort_order: number; beds: number; free: number };

/** Active wards of the unit with total and free beds; the four admission wards first. */
export function useWardsFree(unitId?: string, refreshKey = 0) {
  const [wards, setWards] = useState<WardFree[]>([]);
  useEffect(() => {
    if (!unitId) return;
    (async () => {
      const [w, b, occ] = await Promise.all([
        supabase.from('wards').select('id, code, name, kind, sort_order').eq('unit_id', unitId).eq('active', true).order('sort_order'),
        supabase.from('ward_beds').select('id, ward_id').eq('unit_id', unitId).eq('active', true),
        supabase.from('bed_assignments').select('bed_id').eq('unit_id', unitId).is('to_at', null),
      ]);
      const busy = new Set((occ.data ?? []).map((x: { bed_id: string }) => x.bed_id));
      const beds = (b.data as { id: string; ward_id: string }[]) ?? [];
      const rank = (c: string) => { const i = WARD_BUTTONS.indexOf(c); return i < 0 ? 99 : i; };
      setWards(((w.data as Omit<WardFree, 'beds' | 'free'>[]) ?? []).map((x) => ({
        ...x, beds: beds.filter((y) => y.ward_id === x.id).length, free: beds.filter((y) => y.ward_id === x.id && !busy.has(y.id)).length,
      })).sort((a, z) => rank(a.code) - rank(z.code) || a.sort_order - z.sort_order));
    })();
  }, [unitId, refreshKey]);
  return wards;
}

/** Big one-tap ward buttons (MSW · FSW · SICU · Specialty Ward), showing free beds. Only one can be chosen. */
export function WardButtons({ wards, value, onChange, showOther }: { wards: WardFree[]; value: string; onChange: (id: string) => void; showOther?: boolean }) {
  const main = wards.filter((w) => WARD_BUTTONS.includes(w.code));
  const other = wards.filter((w) => !WARD_BUTTONS.includes(w.code));
  const btn = (w: WardFree) => (
    <button key={w.id} type="button" className={value === w.id ? 'teal' : 'ghost'} disabled={w.free === 0}
      style={{ padding: '14px 8px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, minHeight: 64 }}
      onClick={() => onChange(w.id)}>
      <span style={{ fontSize: 16 }}>{wardShort(w.code, w.name)}</span>
      <span style={{ fontSize: 12, fontWeight: 500, opacity: .85 }}>{w.free ? `${w.free} free` : 'Full'}</span>
    </button>
  );
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="grid g2">{main.map(btn)}</div>
      {showOther && other.length > 0 && <div className="grid g2">{other.map(btn)}</div>}
    </div>
  );
}
