'use client';
// Shared lists and types for the unit workflow screens: routing, orders, pre-op orders, Minor OT, endoscopy planner.

/** Destinations a patient can be sent to in one step (several at once). */
export const DESTINATIONS = [
  { k: 'admit', label: 'Admit', hint: 'Ward bed and inpatient census' },
  { k: 'major', label: 'Major OT', hint: 'Major OT waiting list' },
  { k: 'minor', label: 'Minor OT', hint: 'Minor OT register (local anaesthesia)' },
  { k: 'emergency', label: 'Emergency OT', hint: 'Major OT, emergency priority' },
  { k: 'endoscopy', label: 'Endoscopy', hint: 'Endoscopy planner' },
] as const;
export type Dest = (typeof DESTINATIONS)[number]['k'];

/** Wards shown as admission buttons, in this order. Other active wards appear after them. */
export const WARD_BUTTONS = ['MSW', 'FSW', 'SICU', 'SW'];
export const wardShort = (code: string, name: string) =>
  ({ MSW: 'MSW', FSW: 'FSW', SICU: 'SICU', SW: 'Specialty Ward' } as Record<string, string>)[code] ?? name.replace(' / Other beds', '');

export const ENDO_TYPES: Record<string, string> = { ugi: 'UGI Scopy', colonoscopy: 'Colonoscopy' };
export const ANAESTHESIA = ['SA', 'GA', 'LA', 'Regional block', 'Sedation'];

// ---------------------------------------------------------------- orders
export type OrderRow = {
  id: string; admission_id: string; unit_id: string; category: string; subtype: string | null; item: string; details: Record<string, string>;
  instructions: string | null; due_at: string | null; assigned_person_id: string | null; status: string; status_reason: string | null;
  replaces_id: string | null; completion_note: string | null; created_at: string; completed_at: string | null; discontinued_at: string | null;
  label: string; ordered_by_name: string | null; completed_by_name: string | null; discontinued_by_name: string | null;
  assigned_name: string | null; overdue: boolean; patient_id: string;
};
export const ORDER_CATEGORY: Record<string, string> = {
  diet: 'Diet', medication: 'Medication', investigation: 'Investigation', nursing: 'Nursing / ward', other: 'Other', preop: 'Pre-op',
};
export const ORDER_STATUS: Record<string, string> = { active: 'Active', completed: 'Completed', discontinued: 'Stopped', modified: 'Changed' };

export const DIETS = ['Normal diet', 'Diabetic diet', 'Liquid diet', 'Soft diet', 'Nil per oral (NPO)'];
export const ROUTES = ['Oral', 'IV', 'IM', 'SC', 'Topical', 'PR', 'Inhaled', 'Sublingual', 'Per NG tube'];
export const FREQUENCIES = ['OD', 'BD', 'TDS', 'QID', 'HS', 'SOS', 'STAT', 'Q4H', 'Q6H', 'Q8H'];
export const INVESTIGATIONS: Record<string, { label: string; items: string[] }> = {
  blood: { label: 'Blood', items: ['CBC', 'RFT', 'LFT', 'Serum electrolytes', 'RBS', 'HbA1c', 'Coagulation profile (PT/INR)', 'Blood grouping & crossmatch', 'Viral markers', 'ABG', 'Blood culture', 'Serum amylase / lipase', 'CRP'] },
  radiology: { label: 'Radiology', items: ['Chest X-ray', 'X-ray abdomen (erect)', 'USG abdomen', 'CECT abdomen', 'CT', 'MRI', 'Arterial Doppler', 'Venous Doppler'] },
  other: { label: 'Other', items: ['ECG', '2D Echo', 'Urine routine', 'Urine culture', 'Pus culture & sensitivity', 'Histopathology', 'FNAC'] },
};
export const NURSING: { k: string; label: string; options?: string[] }[] = [
  { k: 'vitals', label: 'Vitals monitoring', options: ['Hourly', '2nd hourly', '4th hourly', '6th hourly', '8th hourly'] },
  { k: 'io', label: 'Intake / output chart', options: ['Strict I/O', 'Daily I/O'] },
  { k: 'urine', label: 'Urine output monitoring', options: ['Hourly', '4th hourly', 'Per shift'] },
  { k: 'drain', label: 'Drain monitoring', options: ['Per shift', 'Daily', 'Record nature and volume'] },
  { k: 'wound', label: 'Wound care', options: ['Inspect daily', 'Keep dry', 'Report soakage'] },
  { k: 'dressing', label: 'Dressing', options: ['Daily', 'Alternate days', 'SOS', 'Twice daily'] },
  { k: 'mobilise', label: 'Mobilisation', options: ['Bed rest', 'Sit up in bed', 'Ambulate with support', 'Ambulate freely'] },
  { k: 'custom', label: 'Other instruction' },
];
export const OTHER_ORDERS = [
  { k: 'opinion', label: 'Specialist opinion' }, { k: 'procedure', label: 'Procedure' }, { k: 'physio', label: 'Physiotherapy' },
  { k: 'transfusion', label: 'Blood transfusion' }, { k: 'custom', label: 'Custom order' },
];
export const SPECIALTIES = ['Medicine', 'Cardiology', 'Nephrology', 'Pulmonology', 'Endocrinology', 'Anaesthesia', 'Obstetrics & Gynaecology', 'Orthopaedics', 'Urology', 'Vascular surgery', 'Psychiatry', 'Dermatology'];

/** Pre-op order checklist. `sync` items also update the OT booking checklist when completed. */
export const PREOP_ORDERS: { k: string; label: string; field?: 'datetime' | 'text'; outcomes?: { v: string; label: string }[]; sync?: boolean }[] = [
  { k: 'procedure', label: 'Planned procedure', field: 'text' },
  { k: 'npo', label: 'NPO from', field: 'datetime' },
  { k: 'investigations', label: 'Pre-operative investigations', field: 'text' },
  { k: 'pac', label: 'Anaesthesia evaluation (PAC)', sync: true, outcomes: [{ v: 'fit', label: 'Fit' }, { v: 'fit_high_risk', label: 'Fit (high risk)' }, { v: 'unfit', label: 'Unfit' }] },
  { k: 'physician', label: 'Physician fitness / specialist clearance', sync: true, field: 'text' },
  { k: 'crossmatch', label: 'Blood grouping and crossmatching', sync: true, field: 'text' },
  { k: 'consent', label: 'Consent verification', sync: true },
  { k: 'site_marking', label: 'Site marking' },
  { k: 'premed', label: 'Pre-operative medications', field: 'text' },
  { k: 'antibiotic', label: 'Antibiotic prophylaxis', field: 'text' },
  { k: 'shifting', label: 'Preparation and shifting instructions', field: 'text' },
];

// ---------------------------------------------------------------- booking checklists
export type Check = {
  id: string; booking_id: string; kind: string; item: string; label: string; grp: string | null; required: boolean; sort_order: number;
  status: 'pending' | 'done'; done_on: string | null; done_at: string | null; done_by_name: string | null; result: string | null;
  remarks: string | null; document_id: string | null;
};

/** Short summary of a Major OT investigation checklist, e.g. "9/10 done · ECG pending". */
export function invxSummary(ok: boolean, pending: string | null) {
  if (ok) return 'Complete';
  return pending ? `Pending: ${pending}` : 'Not started';
}
