import { z } from 'zod';
import { DEFAULT_VM_SETTINGS, VM_IGNORE_FIELDS, VM_PLATFORMS, type VmIgnoreField, type VmSettings } from '../../shared/vms';
import type { DbClient } from '../db/pool';

export const VM_SETTINGS_KEY = 'vm_inventory';

/** A regular expression an administrator may store: valid and without constructs that can take forever */
const safeRegex = (example: string) =>
  z
    .string()
    .trim()
    .max(200)
    .superRefine((v, ctx) => {
      try {
        new RegExp(v, 'i');
      } catch {
        ctx.addIssue({ code: 'custom', message: 'Not a valid regular expression' });
        return;
      }
      // nested quantifiers like (A+)+ can take forever on some names
      if (/\([^)]*[+*}][^)]*\)\s*[+*{]/.test(v) || /\\[1-9]/.test(v)) ctx.addIssue({ code: 'custom', message: `Nested repetitions and back-references are not allowed – keep the pattern simple, e.g. ${example}` });
    });

const ignoreRuleSchema = z
  .object({
    field: z.enum(Object.keys(VM_IGNORE_FIELDS) as [VmIgnoreField, ...VmIgnoreField[]]),
    match: z.string().trim().min(1).max(200),
    label: z.string().trim().max(120).default(''),
  })
  .superRefine((r, ctx) => {
    if (r.field === 'tag') return;
    const res = safeRegex(VM_IGNORE_FIELDS[r.field].placeholder).safeParse(r.match);
    if (!res.success) ctx.addIssue({ code: 'custom', path: ['match'], message: res.error.issues[0]?.message ?? 'Invalid pattern' });
  });

export const vmSettingsSchema = z.object({
  vmPattern: safeRegex('^[A-Z0-9]{3}VM'),
  prefixLength: z.number().int().min(0).max(10),
  staleDays: z.number().int().min(1).max(3650),
  backupMaxAgeHours: z.number().int().min(1).max(24 * 365),
  platformRules: z
    .array(z.object({ match: z.string().trim().min(1).max(100), platform: z.enum(VM_PLATFORMS), virtual: z.boolean() }))
    .max(100),
  ignoreRules: z.array(ignoreRuleSchema).max(50),
});

export async function loadVmSettings(db: DbClient): Promise<VmSettings> {
  const { rows } = await db.query<{ value: Partial<VmSettings> }>('SELECT value FROM app_setting WHERE key = $1', [VM_SETTINGS_KEY]);
  const stored = rows[0]?.value ?? {};
  const merged = { ...DEFAULT_VM_SETTINGS, ...stored };
  const parsed = vmSettingsSchema.safeParse(merged);
  return parsed.success ? parsed.data : DEFAULT_VM_SETTINGS;
}
