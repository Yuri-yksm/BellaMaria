/** Datas especiais. A foto só sai nos dias anteriores à data e volta no ano seguinte. */
export type Season = { id: string; name: string; date: string; lead: number };

// `date` é "mês-dia" ou uma regra, para as datas que mudam a cada ano.
export const BUILT_IN: Season[] = [
  { id: 'mulher', name: 'Dia da Mulher', date: '03-08', lead: 10 },
  { id: 'pascoa', name: 'Páscoa', date: 'easter', lead: 30 },
  { id: 'maes', name: 'Dia das Mães', date: 'mothers', lead: 15 },
  { id: 'namorados', name: 'Dia dos Namorados', date: '06-12', lead: 15 },
  { id: 'pais', name: 'Dia dos Pais', date: 'fathers', lead: 15 },
  { id: 'criancas', name: 'Dia das Crianças', date: '10-12', lead: 15 },
  { id: 'natal', name: 'Natal', date: '12-25', lead: 30 },
];

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (day: string, n: number) => iso(Date.parse(day) + n * 86_400_000);

function secondSunday(year: number, month: number) {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  return iso(Date.UTC(year, month - 1, 8 + (7 - first) % 7));
}
function easter(y: number) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - c % 4) % 7;
  const n = h + l - 7 * Math.floor((a + 11 * h + 22 * l) / 451) + 114;
  return iso(Date.UTC(y, Math.floor(n / 31) - 1, n % 31 + 1));
}
export function dateIn(s: Season, year: number): string {
  if (s.date === 'easter') return easter(year);
  if (s.date === 'mothers') return secondSunday(year, 5);
  if (s.date === 'fathers') return secondSunday(year, 8);
  return `${year}-${s.date}`;
}

/** Próxima vez da data (o próprio dia conta) e o primeiro dia em que as fotos saem. */
export function upcoming(s: Season, day: string) {
  const year = Number(day.slice(0, 4));
  const date = dateIn(s, year) >= day ? dateIn(s, year) : dateIn(s, year + 1);
  const from = addDays(date, -s.lead);
  return { date, from, active: day >= from };
}
