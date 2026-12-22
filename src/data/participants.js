export const DEFAULT_FAMILIES = [];

export function normalizeNik(nik) {
  return String(nik || '').replace(/\s+/g, '').trim();
}

export function findByNik(list, nik) {
  const clean = normalizeNik(nik).toLowerCase();
  if (!clean) return null;
  return list.find((p) => normalizeNik(p.nik).toLowerCase() === clean) || null;
}

export function getStats(list, attendanceMap) {
  const totalKeluarga = list.length;
  const totalOrang = list.reduce((sum, f) => sum + Number(f.totalKeluarga || 0), 0);
  let hadirKeluarga = 0;
  let hadirOrang = 0;
  for (const f of list) {
    const rec = attendanceMap[f.nik];
    if (rec) {
      hadirKeluarga += 1;
      const total = Number(f.totalKeluarga || 0);
      const aktual = Number(rec.count);
      hadirOrang += Number.isFinite(aktual) && aktual >= 1 ? Math.min(Math.floor(aktual), total) : total;
    }
  }
  return {
    totalKeluarga,
    totalOrang,
    hadirKeluarga,
    hadirOrang,
    belumKeluarga: totalKeluarga - hadirKeluarga,
  };
}
