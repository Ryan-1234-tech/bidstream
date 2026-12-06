// All amounts on the wire are integer paise. 1 lakh = ₹1,00,000; 1 crore = ₹1,00,00,000.
export const LAKH = 100_000 * 100;
export const CRORE = 100 * LAKH;

export function fmt(paise: number | null | undefined): string {
  if (paise == null) return '—';
  if (paise >= CRORE) return `₹${trim(paise / CRORE)} Cr`;
  if (paise >= LAKH) return `₹${trim(paise / LAKH)} L`;
  return `₹${(paise / 100).toLocaleString('en-IN')}`;
}

function trim(n: number) {
  return n.toFixed(2).replace(/\.?0+$/, '');
}

export const lakhsToPaise = (l: number) => Math.round(l * LAKH);
export const croresToPaise = (c: number) => Math.round(c * CRORE);
