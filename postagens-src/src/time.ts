// Brasília não adota horário de verão desde 2019: UTC-3 fixo.
const OFFSET = 3 * 3_600_000;

export function localParts(ms: number): { day: string; time: string } {
  const iso = new Date(ms - OFFSET).toISOString();
  return { day: iso.slice(0, 10), time: iso.slice(11, 16) };
}

export function toMs(day: string, time: string): number {
  return Date.parse(`${day}T${time}:00-03:00`);
}

export const isTime = (v: unknown): v is string =>
  typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

export const isDay = (v: unknown): v is string => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const ms = toMs(v, '12:00');
  return !Number.isNaN(ms) && localParts(ms).day === v;
};
