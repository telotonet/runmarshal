export type Entry = {
  id: string;
  kind: string;
  name: string;
  aliases: string[];
  fields: Record<string, string>;
  updated: number;
};

const norm = (s: string): string =>
  s.toLowerCase().replace(/ё/g, 'е').normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');

const tokens = (s: string): string[] => norm(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

// equality allowing short inflection/prefix differences (Russian/English stems)
const stemEq = (a: string, b: string): boolean => {
  if (a === b) return true;
  if (a.length < 3 || b.length < 3) return false;
  const m = Math.min(a.length, b.length);
  let i = 0;
  while (i < m && a[i] === b[i]) i++;
  return i >= 3 && i >= m - 1;
};

const hits = (q: string, ts: string[]): boolean => ts.some((t) => stemEq(q, t));

const safe = (s: string): string => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();

export function rank(rows: Entry[], query: string, limit: number): Entry[] {
  const byRec = [...rows].sort((a, b) => b.updated - a.updated || (a.id < b.id ? -1 : 1));
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : byRec.length;
  const q = tokens(query);
  if (q.length === 0) return byRec.slice(0, cap);

  const scored: { row: Entry; tier: number }[] = [];
  for (const row of byRec) {
    const phrase = [row.name,...row.aliases].some(s => (' '+tokens(s).join(' ')+' ').includes(' '+q.join(' ')+' '))
    if (q.length > 1 && phrase) {
      scored.push({ row, tier: 3 }); // exact phrase
      continue;
    }
    const al = row.aliases.flatMap(tokens);
    const na = tokens(row.name);
    const fi = [row.kind,row.id,...Object.values(row.fields)].flatMap(tokens);
    let tier = 3;
    let miss = false;
    for (const t of q) {
      const h = hits(t, al) ? 3 : hits(t, na) ? 2 : hits(t, fi) ? 1 : 0;
      if (h === 0) { miss = true; break; } // require full keyword coverage
      if (h < tier) tier = h;
    }
    if (!miss) scored.push({ row, tier });
  }
  scored.sort((a, b) => b.tier - a.tier || b.row.updated - a.row.updated || (a.row.id < b.row.id ? -1 : 1));
  return scored.slice(0, cap).map((s) => s.row);
}

export function brief(rows: Entry[], budget: number): string {
  const out: string[] = [];
  let used = 0;
  for (const r of rows) {
    const fields = Object.entries(r.fields).map(([k, v]) => `${safe(k)}=${safe(v)}`).join('; ');
    const line = `${safe(r.id)} [${safe(r.kind)}] ${safe(r.name)}${fields ? ` {${fields}}` : ''}`;
    const cost = line.length + (out.length ? 1 : 0);
    if (used + cost > budget) continue;
    used += cost;
    out.push(line);
  }
  return out.join('\n');
}
