import crypto from "crypto";
import type { MatchDataRow } from "../db-writer";

// SUPA-EGRESS (2026-12-11): İptal tespiti (`detectAndMarkCancelledMatches`) dosya her değiştiğinde
// dokunulan maçların TÜM aktif satırlarını kadrolarıyla DB'den okuyordu (gündüz ölçümünde egress'in
// ~%22'si). Bu satırların çoğu az önce AYNI turda aynı dosyadan yazılmış olup bellekte duruyor.
// Mantık değişmesin diye bellekteki satıra körü körüne güvenilmez: DB'den her satırın sadece
// parmak izi (md5) okunur; bellekteki aday satırın parmak izi BİREBİR aynıysa onun verisi kullanılır,
// değilse o satır eskisi gibi DB'den tam okunur. En kötü durum = eski davranış.
//
// Kodlama enjektif: her değer "N" (null) ya da "S<kod noktası sayısı>:<metin>", dizi
// "A<eleman sayısı>:" + elemanlar. SQL ikizi `FINGERPRINT_SQL` aynı kuralı uygular
// (Postgres length() kod noktası sayar → JS'te [...s].length).

// Parmak izine giren alanlar — `MATCH_DATA_SELECT`'in id/contentKey dışındaki alanları, aynı sırayla.
const SCALAR_FIELDS = ["macAdi", "tarih", "saat", "salon", "kategori", "altKategori", "hafta", "sezon", "ligTuru", "kaynakDosya"] as const;
const ARRAY_FIELDS = ["hakemler", "masaGorevlileri", "saglikcilar", "istatistikciler", "gozlemciler", "sahaKomiserleri"] as const;

function encScalar(v: string | number | null | undefined): string {
    if (v === null || v === undefined) return "N";
    const s = String(v);
    return `S${[...s].length}:${s}`;
}

function encArray(arr: (string | null)[] | null | undefined): string {
    if (arr === null || arr === undefined) return "N";
    return `A${arr.length}:` + arr.map(encScalar).join("");
}

// Bellekteki satırın parmak izi — `FINGERPRINT_SQL` ile birebir aynı metnin md5'i.
export function matchDataRowFingerprint(r: MatchDataRow): string {
    const parts = [
        ...SCALAR_FIELDS.map(f => encScalar(r[f])),
        ...ARRAY_FIELDS.map(f => encArray(r[f])),
    ];
    return crypto.createHash("md5").update(parts.join(""), "utf8").digest("hex");
}

// SQL ikizi (parsed_matches satırı için). Sütun adları sabit — kullanıcı girdisi içermez.
const sqlScalar = (col: string) => `CASE WHEN "${col}" IS NULL THEN 'N' ELSE 'S' || length("${col}"::text) || ':' || "${col}"::text END`;
const sqlArray = (col: string) =>
    `CASE WHEN "${col}" IS NULL THEN 'N' ELSE 'A' || cardinality("${col}") || ':' || COALESCE((SELECT string_agg(CASE WHEN e IS NULL THEN 'N' ELSE 'S' || length(e) || ':' || e END, '' ORDER BY o) FROM unnest("${col}") WITH ORDINALITY AS u(e, o)), '') END`;
export const FINGERPRINT_SQL = `md5(${[...SCALAR_FIELDS.map(sqlScalar), ...ARRAY_FIELDS.map(sqlArray)].join(" || ")})`;

export interface FingerprintRow {
    id: number;
    matchKey: string;
    driveFileId: number | null;
    contentKey: string | null;
    fp: string;
}

// Parmak izi satırlarını bellekteki adaylarla eşler. Sıra DB sorgusunun sırasıyla aynı kalır.
// `reused`: verisi bellekten alınan satırlar (id/matchKey/driveFileId/contentKey DB'den),
// `fetchIds`: tam okunması gereken satırlar.
export function planActiveRowReuse<T extends MatchDataRow>(
    fpRows: FingerprintRow[],
    memoryByMatchKey: Map<string, T[]>,
): { resolved: (({ id: number; matchKey: string; driveFileId: number | null; contentKey: string | null } & MatchDataRow) | null)[]; fetchIds: number[] } {
    const resolved: (({ id: number; matchKey: string; driveFileId: number | null; contentKey: string | null } & MatchDataRow) | null)[] = [];
    const fetchIds: number[] = [];
    for (const r of fpRows) {
        const hit = (memoryByMatchKey.get(r.matchKey) ?? []).find(m => matchDataRowFingerprint(m) === r.fp);
        if (hit) {
            resolved.push({
                id: r.id, matchKey: r.matchKey, driveFileId: r.driveFileId, contentKey: r.contentKey,
                macAdi: hit.macAdi, tarih: hit.tarih, saat: hit.saat, salon: hit.salon, kategori: hit.kategori,
                altKategori: hit.altKategori, hafta: hit.hafta, sezon: hit.sezon, ligTuru: hit.ligTuru,
                kaynakDosya: hit.kaynakDosya, hakemler: hit.hakemler, masaGorevlileri: hit.masaGorevlileri,
                saglikcilar: hit.saglikcilar, istatistikciler: hit.istatistikciler, gozlemciler: hit.gozlemciler,
                sahaKomiserleri: hit.sahaKomiserleri,
            });
        } else {
            resolved.push(null);
            fetchIds.push(r.id);
        }
    }
    return { resolved, fetchIds };
}
