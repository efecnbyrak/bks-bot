import crypto from "crypto";
import { db } from "./db";
import { MatchData, nameMatches } from "./lib/match-parser";
import { DriveSpreadsheet } from "./lib/google-drive";
import { logger } from "./logger";
import { runPerKeyInBatches } from "./lib/per-key-batches";
import { isMatchStarted } from "./lib/match-time";
import { FINGERPRINT_SQL, FingerprintRow, planActiveRowReuse } from "./lib/active-row-reuse";

// İlk kurulum koruması: DB'de hiç parsedMatch yoksa bu, sistemin ilk çalışması demektir.
// Bu durumda tüm atamalar "yeni" sayılacağından, binlerce yanlış bildirim gitmemesi için
// çağıran taraf (index.ts) bildirim gönderimini tamamen atlamalı.
export async function isFirstEverSync(): Promise<boolean> {
    const count = await db.parsedMatch.count();
    return count === 0;
}

export function computeMatchKey(match: MatchData): string {
    const hakemlerSorted = [...match.hakemler].sort().join("|");
    const masaSorted = [...match.masa_gorevlileri].sort().join("|");
    const norm = (s: string) => (s ?? "").trim().toLowerCase();
    const raw = `${norm(match.mac_adi)}|${norm(match.tarih)}|${norm(match.saat ?? "")}|${norm(match.salon ?? "")}|${hakemlerSorted}|${masaSorted}`;
    return crypto.createHash("sha256").update(raw).digest("hex").substring(0, 32);
}

// Hakemler/masa dahil etmeden maç kimliğini hashler.
// Aynı maçın farklı dosyalara (arşiv dahil) taşınıp taşınmadığını tespit etmek için kullanılır.
// Salon BİLEREK anahtara dahil DEĞİL: federasyon salonu bazı dosyalarda (ör.
// TBF-FIBA-MİLLİ) sonradan giriyor, salon anahtara dahilken salon dolduğu anda
// aynı maç yeni bir contentKey alıyor, kullanıcının atandığı eski (salonsuz) satır
// "dosyada yok" sanılıp yanlış iade adayı üretiliyordu (2026-10-05, madde 10) — bu
// yüzden o dosyada iade tespiti FAZ 1 sigortası tarafından tamamen bloke oluyordu.
// Web tarafındaki ikiz (`lib/matches/match-utils.ts` → `contentKey`) AYNI turda
// değişti — biri değişirse diğeri de değişmek zorunda.
// Hash'lenmeden önceki ham anahtar — web `lib/matches/match-utils.ts` → `contentKey`
// ile BİREBİR aynı string'i üretmek zorunda (ikiz, testlerde aynı fixture'larla kilitli).
// İç boşluklar tekleştirilir (2026-10-28, web ile eşitlendi). 3x3 istisnası: aynı
// ad/gün/saatte birden çok 3x3 maçı ayrı maçtır (farklı hakem atanıyor) — satır
// numarası biliniyorsa anahtara eklenir, diğer maçların anahtarı değişmez.
//
// 2026-11-10: `kaynak_satir` artık 3x3 için FİZİKSEL Excel satır numarası değil,
// `assignThreeXThreeOrder` (match-parser.ts) tarafından hesaplanan GRUP-İÇİ sıra
// (aynı dosya+sekme+mac_adi+tarih+saat+salon grubundaki 0,1,2,... index). Eskiden
// fiziksel satır numarası kullanılıyordu — federasyon sayfaya satır ekleyip
// çıkardığında bu numara kayıyor, her kayışta aynı 3x3 maçı "yeni maç" sayılıp
// öncekiler zincirleme sahte iptal ediliyordu, atama hiçbir zaman gerçekten
// taşınmıyordu (14 maç/78 kişi etkilendi — bkz.
// scripts/detect-3x3-row-shift-cancellations.ts). Grup-içi sıra, grup DIŞINDAKİ
// bir satırın eklenip çıkarılmasından etkilenmez — sadece AYNI 3x3 grubunun kendi
// içindeki sıra değişirse kayar (çok daha nadir). Atamalar sayfası sıralaması
// (`lib/matches/suggestion-order.ts` → `compareExcelOrder`, web) 3x3 maçlarında bu
// yeni (daha az isabetli ama veri kaybettirmeyen) sırayı kullanır; diğer tüm maç
// türlerinde `kaynak_satir` hâlâ fiziksel satır numarasıdır, DEĞİŞMEDİ.
export function contentKeyRaw(match: Pick<MatchData, "mac_adi" | "tarih" | "saat" | "kaynak_satir">): string {
    const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    const base = `${norm(match.mac_adi)}|${norm(match.tarih)}|${norm(match.saat ?? "")}`;
    // Web `isThreeXThreeMatch` (lib/payment-category.ts) ikizi.
    const is3x3 = (match.mac_adi ?? "").trim().toLowerCase() === "3x3 - 3x3";
    if (is3x3 && match.kaynak_satir != null) return `${base}|#${match.kaynak_satir}`;
    return base;
}

export function computeContentKey(match: MatchData): string {
    return crypto.createHash("sha256").update(contentKeyRaw(match)).digest("hex").substring(0, 32);
}

// "20 Aralık 2025 Cumartesi" gibi uzun Türkçe tarihler bazı kaynak dosyalarda
// (OKUL İL VE İLÇE, ARŞİV TBF-FIBA-MİLLİ MAÇLAR, ARŞİV ÖZEL LİG VE ÜNİVERSİTE)
// sayısal DD.MM.YYYY yerine kullanılıyor — eski regex bunu hiç tanımıyordu,
// tarihDate NULL kalıyordu (568 satır, 2026-09-29'da tespit edildi). Web tarafı
// tarihDate:null kayıtları sezon filtresinde bilerek görünür bıraktığı için bu,
// eski VE yeni sezon maçlarının ayrıştırılamayıp karışık görünmesine yol açıyordu.
const TURKISH_MONTHS: Record<string, string> = {
    "ocak": "01", "şubat": "02", "subat": "02", "mart": "03", "nisan": "04",
    "mayıs": "05", "mayis": "05", "haziran": "06", "temmuz": "07", "ağustos": "08",
    "agustos": "08", "eylül": "09", "eylul": "09", "ekim": "10", "kasım": "11",
    "kasim": "11", "aralık": "12", "aralik": "12",
};

// Makul sezon aralığı dışındaki yıllar reddedilir. Gerçek veride bir satırın tarihi
// "05.12.22025" yazılmıştı (fazladan 2) — regex `(\d{4})` kısmı "2202"yi yakalayıp
// tarihi 2202 yılına atıyordu. Böyle bir kayıt hem listelerde geleceğe düşüyor hem de
// eski sezon temizliğinden kaçıyordu (2026-09-30'da 5 kayıt bulundu).
const MIN_YEAR = 2015;
const MAX_YEAR = 2100;

function buildUtcDate(year: string, month: string, day: string): Date | null {
    const y = parseInt(year, 10);
    if (y < MIN_YEAR || y > MAX_YEAR) return null;
    const d = new Date(`${year}-${month}-${day}T00:00:00.000Z`);
    return isNaN(d.getTime()) ? null : d;
}

export function parseTarihDate(tarih: string): Date | null {
    if (!tarih) return null;

    // Yılı tam 4 haneye sınırlıyoruz: `(\d{4})` ucu açık olduğu için "22025" gibi
    // yazım hatalarında ilk dört haneyi ("2202") yıl sanıyordu.
    const numeric = tarih.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?!\d)/);
    if (numeric) {
        const [, day, month, year] = numeric;
        return buildUtcDate(year, month.padStart(2, "0"), day.padStart(2, "0"));
    }

    const turkish = tarih.match(/(\d{1,2})\s+([a-zçğıöşü]+)\s+(\d{4})(?!\d)/i);
    if (turkish) {
        const [, day, monthName, year] = turkish;
        const month = TURKISH_MONTHS[monthName.toLocaleLowerCase("tr")];
        if (!month) return null;
        return buildUtcDate(year, month, day.padStart(2, "0"));
    }

    return null;
}

export async function upsertDriveFile(
    file: DriveSpreadsheet,
    folderKey: string,
    rowCount: number,
    parseError?: string
): Promise<number> {
    const record = await db.driveFile.upsert({
        where: { driveFileId: file.id },
        create: {
            driveFileId: file.id,
            driveFolderKey: folderKey,
            fileName: file.name,
            mimeType: file.mimeType,
            resourceKey: file.resourceKey,
            md5Checksum: file.md5Checksum,
            modifiedTime: file.modifiedTime ? new Date(file.modifiedTime) : null,
            lastProcessedAt: new Date(),
            lastProcessedMd5: file.md5Checksum ?? null,
            rowCount,
            parseError: parseError ?? null,
            isActive: true,
        },
        update: {
            fileName: file.name,
            md5Checksum: file.md5Checksum,
            modifiedTime: file.modifiedTime ? new Date(file.modifiedTime) : null,
            lastProcessedAt: new Date(),
            lastProcessedMd5: file.md5Checksum ?? null,
            rowCount,
            parseError: parseError ?? null,
            isActive: true,
        },
    });
    return record.id;
}

// TBF/Milli sheet sekmelerinin "son başarılı işlenen içerik" parmak izi. Drive
// dosyalarında lastProcessedMd5 md5'i tutar; sheet sözde dosyalarında (md5 yok)
// aynı kolon sekme parmak izi için kullanılıyor. upsertDriveFile bu kolonu her
// işlemin başında null'a çeker, işlem başarıyla bitince markDriveFileFingerprint yazar.
export async function getDriveFileFingerprint(driveFileId: string): Promise<string | null> {
    const row = await db.driveFile.findUnique({
        where: { driveFileId },
        select: { lastProcessedMd5: true },
    });
    return row?.lastProcessedMd5 ?? null;
}

export async function markDriveFileFingerprint(driveFileDbId: number, fingerprint: string): Promise<void> {
    await db.driveFile.update({
        where: { id: driveFileDbId },
        data: { lastProcessedMd5: fingerprint },
    });
}

const BATCH_SIZE = 500;

// Bu süreçte (tek sync turu) ParsedMatch'e yazıldı mı? Aktif contentKey ikizi sadece bu
// yazma yoluyla oluşabilir (iptaller satır azaltır, web taslak satırlarında contentKey null);
// index.ts konsolidasyon taramasını yazma olmayan turlarda atlamak için okur.
let parsedMatchesWritten = false;
export function didWriteParsedMatchesThisRun(): boolean {
    return parsedMatchesWritten;
}

// Bir maçın parsed_matches satırı — upsert'in yazdığı nesne. İptal tespiti de bellekteki
// satırı DB'dekiyle karşılaştırırken (active-row-reuse.ts) AYNI nesneyi kurar; tek yerde durur.
export function toParsedMatchRow(match: MatchData, driveFileDbId: number, sezon: string) {
    return {
        matchKey: computeMatchKey(match),
        contentKey: computeContentKey(match),
        macAdi: match.mac_adi,
        tarih: match.tarih,
        tarihDate: parseTarihDate(match.tarih),
        saat: match.saat ?? null,
        salon: match.salon ?? null,
        kategori: match.kategori,
        hafta: match.hafta ?? null,
        sezon,
        ligTuru: match.ligTuru,
        grup: match.grup ?? null,
        altKategori: match.altKategori ?? null,
        hakemler: match.hakemler,
        masaGorevlileri: match.masa_gorevlileri,
        saglikcilar: match.saglikcilar,
        istatistikciler: match.istatistikciler,
        gozlemciler: match.gozlemciler,
        sahaKomiserleri: match.sahaKomiserleri,
        kaynakDosya: match.kaynak_dosya,
        kaynakSekme: match.kaynak_sekme ?? null,
        kaynakSatir: match.kaynak_satir ?? null,
        driveFileId: driveFileDbId,
    };
}

export async function upsertParsedMatches(
    matches: MatchData[],
    driveFileDbId: number,
    sezon: string
): Promise<number[]> {
    if (matches.length > 0) parsedMatchesWritten = true;
    const rows = matches.map(match => toParsedMatchRow(match, driveFileDbId, sezon));


    // Batch insert: skip duplicates on matchKey, then update changed rows
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
        const batch = rows.slice(i, i + BATCH_SIZE);
        await db.parsedMatch.createMany({ data: batch, skipDuplicates: true });

        // Update existing rows in this batch (createMany skips them, we need to sync changes)
        const keys = batch.map(r => r.matchKey);
        const existing = await db.parsedMatch.findMany({
            where: { matchKey: { in: keys } },
            select: { id: true, matchKey: true, cancelledAt: true },
        });
        const existingKeys = new Set(existing.map((e: { matchKey: string }) => e.matchKey));
        const toUpdate = batch.filter(r => existingKeys.has(r.matchKey));

        // İPTALİ GERİ AÇMA (2026-10-05): matchKey kadroyu da hashliyor, yani bu satırın
        // kadrosu dosyanın ŞU ANKİ hâlinde birebir duruyor demektir — o hâlde satır
        // gerçek, iptal işareti yanlış kalmış. Eskiden iptal hiç geri alınmıyordu;
        // bir kez yanlış tarafa iptal konduğunda (bkz. kanonik satır seçimi) satır
        // sonsuza dek ölü kalıyor, iade tespiti de onu hiç görmüyordu.
        // İade edilmiş satırlar bundan etkilenmez: iade sonrası kadro değiştiği için
        // o satırın matchKey'i artık dosyada bulunmaz.
        const reopened = existing.filter((e: { cancelledAt: Date | null }) => e.cancelledAt !== null);
        if (reopened.length > 0) {
            logger.info("Dosyada hâlâ var olan iptalli satırların iptali geri alındı", {
                count: reopened.length, ids: reopened.map((e: { id: number }) => e.id).slice(0, 20),
            });
        }

        if (toUpdate.length > 0) {
            const UPDATE_BATCH = 5;
            for (let j = 0; j < toUpdate.length; j += UPDATE_BATCH) {
                const updateBatch = toUpdate.slice(j, j + UPDATE_BATCH);
                // SUPA-EGRESS (2026-12-11): `update` yazdığı satırı tüm sütunlarıyla geri döndürüyordu (sonuç
                // kullanılmıyor; 30 dk'da 949 satır, egress'in %21'i). `updateMany` AYNI yazmayı yapar ve
                // @updatedAt'i yine yeniler (web `excludeStaleRows` / supersede buna bağlı — değişmeyen satır da
                // her turda yazılmaya DEVAM EDER), ama sadece sayı döner. Satır yoksa `update` gibi hata atılır.
                await Promise.all(updateBatch.map(async r => {
                    const res = await db.parsedMatch.updateMany({
                        where: { matchKey: r.matchKey },
                        data: {
                            contentKey: r.contentKey,
                            macAdi: r.macAdi,
                            tarih: r.tarih,
                            tarihDate: r.tarihDate,
                            saat: r.saat,
                            salon: r.salon,
                            kategori: r.kategori,
                            hafta: r.hafta,
                            sezon: r.sezon,
                            ligTuru: r.ligTuru,
                            grup: r.grup,
                            altKategori: r.altKategori,
                            hakemler: r.hakemler,
                            masaGorevlileri: r.masaGorevlileri,
                            saglikcilar: r.saglikcilar,
                            istatistikciler: r.istatistikciler,
                            gozlemciler: r.gozlemciler,
                            sahaKomiserleri: r.sahaKomiserleri,
                            kaynakDosya: r.kaynakDosya,
                            kaynakSekme: r.kaynakSekme,
                            kaynakSatir: r.kaynakSatir,
                            driveFileId: r.driveFileId,
                            cancelledAt: null,
                            cancelReason: null,
                        },
                    });
                    if (res.count !== 1) throw new Error(`parsedMatch güncellenemedi (matchKey=${r.matchKey}, count=${res.count})`);
                }));
            }
        }
    }

    // Fetch all IDs in order
    const allKeys = rows.map(r => r.matchKey);
    const saved = await db.parsedMatch.findMany({
        where: { matchKey: { in: allKeys } },
        select: { id: true, matchKey: true },
    });
    const keyToId = new Map(saved.map((r: { matchKey: string; id: number }) => [r.matchKey, r.id]));
    const ids = rows.map(r => keyToId.get(r.matchKey)).filter((id): id is number => id !== undefined);

    logger.info("ParsedMatch upsert tamamlandı", { count: ids.length });
    return ids;
}

export async function upsertUserMatchAssignment(
    userId: number,
    matchId: number,
    role: string,
    nameInSpreadsheet: string
): Promise<void> {
    await db.userMatchAssignment.upsert({
        where: { userId_matchId: { userId, matchId } },
        create: { userId, matchId, role, nameInSpreadsheet },
        update: { role, nameInSpreadsheet },
    });
}

export async function writeSyncLog(params: {
    syncType: string;
    folderKey: string;
    filesChecked: number;
    filesChanged: number;
    matchesUpserted: number;
    assignmentsBuilt: number;
    durationMs: number;
    errors: string[];
    startedAt: Date;
}): Promise<void> {
    await db.workerSyncLog.create({
        data: {
            ...params,
            completedAt: new Date(),
        },
    });
}

export async function acquireLock(folderKey: string): Promise<boolean> {
    const now = new Date();
    // GitHub Actions job timeout'u 10 dk (.github/workflows/sync-current.yml); force-kill
    // durumunda releaseLock çalışmadan process ölebilir. TTL bu sürenin üzerinde tampon
    // bırakacak şekilde 15 dk seçildi (eskiden 1 saatti — kilitli kalma penceresi çok uzundu).
    const lockExpiry = new Date(now.getTime() + 15 * 60 * 1000); // 15 dk

    const existing = await db.workerSyncState.findUnique({ where: { folderKey } });

    if (existing?.isLocked && existing.lockExpiresAt && existing.lockExpiresAt > now) {
        logger.warn("Klasör kilitli, atlanıyor", { folderKey, expiresAt: existing.lockExpiresAt });
        return false;
    }

    await db.workerSyncState.upsert({
        where: { folderKey },
        create: { folderKey, isLocked: true, lockExpiresAt: lockExpiry, lastSyncAt: now },
        update: { isLocked: true, lockExpiresAt: lockExpiry, lastSyncAt: now },
    });

    return true;
}

export async function releaseLock(folderKey: string, success: boolean): Promise<void> {
    await db.workerSyncState.update({
        where: { folderKey },
        data: {
            isLocked: false,
            lockExpiresAt: null,
            lastSuccessAt: success ? new Date() : undefined,
            consecutiveErrors: success
                ? 0
                : { increment: 1 },
        },
    });
}

// ParsedMatch satırından MatchData kurmak için gereken alanlar ve dönüştürücü —
// iptal taraması ve bildirim teyit kuyruğu (notification-outbox.ts) ortak kullanır.
export const MATCH_DATA_SELECT = {
    id: true, contentKey: true,
    macAdi: true, tarih: true, saat: true, salon: true, kategori: true, altKategori: true,
    hafta: true, sezon: true, ligTuru: true, kaynakDosya: true,
    hakemler: true, masaGorevlileri: true, saglikcilar: true,
    istatistikciler: true, gozlemciler: true, sahaKomiserleri: true,
} as const;

export interface MatchDataRow {
    macAdi: string; tarih: string; saat: string | null; salon: string | null;
    kategori: string; altKategori: string | null; hafta: number | null; sezon: string | null;
    ligTuru: string; kaynakDosya: string;
    hakemler: string[]; masaGorevlileri: string[]; saglikcilar: string[];
    istatistikciler: string[]; gozlemciler: string[]; sahaKomiserleri: string[];
}

export function parsedRowToMatchData(r: MatchDataRow): MatchData {
    return {
        mac_adi: r.macAdi, tarih: r.tarih, saat: r.saat ?? undefined, salon: r.salon ?? undefined,
        kategori: r.kategori, altKategori: r.altKategori ?? undefined, hafta: r.hafta ?? undefined,
        sezon: r.sezon ?? undefined, ligTuru: r.ligTuru,
        hakemler: r.hakemler, masa_gorevlileri: r.masaGorevlileri, saglikcilar: r.saglikcilar,
        istatistikciler: r.istatistikciler, gozlemciler: r.gozlemciler, sahaKomiserleri: r.sahaKomiserleri,
        kaynak_dosya: r.kaynakDosya,
    };
}

export interface CancelledMatchInfo {
    matchId: number;
    matchKey: string;
    macAdi: string;
    tarih: string;
    saat?: string | null;
    affectedUserIds: number[];
    // FAZ 2 — reconcileAndNotify'ın "aynı maça mı yeniden atandı (güncelleme),
    // yoksa başka maça mı taşındı (değişiklik)" ayrımını yapabilmesi için.
    contentKey: string | null;
    // İptal edilen satırın tam hâli — bildirim metnine kategori/salon yazmak ve
    // "aynı maçın tarihi mi değişti" kararını (takım + lig türü) vermek için.
    matchData?: MatchData | null;
}

// FAZ 2 — Kadrosu değiştiği için başka bir aktif satıra taşınan atama.
// Kullanıcı maçtan çıkmadı; sadece federasyon kadroyu kademeli doldururken yeni bir
// ParsedMatch satırı oluştu ve atama oraya taşındı. "Maçınız Güncellendi" bildirimi gider.
export interface ShiftedAssignmentInfo {
    userId: number;
    macAdi: string;
    tarih: string;
    saat?: string | null;
    contentKey: string | null;
    oldMatchData: MatchData | null;
    newMatchData: MatchData | null;
}

// FAZ 1 — Kitlesel sahte iptal sigortası.
// Bir Excel dosyasında başlık satırı bozulur / kolon eşlemesi kayar / salon hücreleri
// toplu boşalırsa, contentKey hesabı topluca değişir ve o dosyadaki neredeyse HERKES
// yanlışlıkla "iptal" adayı olur. Bu fonksiyon böyle anormal bir durumu yakalar:
// tek bir sync'te bir dosyada iade adayı hem mutlak olarak çok (≥25) hem de dosyanın
// aktif atamalarının büyük kısmıysa (>%40), bu bir veri bozulması sayılır → iptal
// YAZILMAZ, bildirim GİTMEZ, log'a uyarı düşer. Federasyonun normal günlük iade hacmi
// (5-24 atama) bu eşiğin çok altında kaldığı için gerçek iptaller etkilenmez.
export function evaluateCancellationSafety(
    candidateAssignmentCount: number,
    totalActiveAssignmentsInFile: number
): { safe: boolean; reason?: string } {
    const MIN_ABSOLUTE = 25;
    const MAX_RATIO = 0.4;

    if (candidateAssignmentCount < MIN_ABSOLUTE) {
        return { safe: true };
    }

    // Dosyada hiç aktif atama görünmüyorsa oran hesaplanamaz — mutlak sayı yüksekse
    // yine de şüpheli kabul edilir.
    const ratio = totalActiveAssignmentsInFile > 0
        ? candidateAssignmentCount / totalActiveAssignmentsInFile
        : 1;

    if (ratio > MAX_RATIO) {
        return {
            safe: false,
            reason: `Anormal toplu iptal: ${candidateAssignmentCount} atama / ${totalActiveAssignmentsInFile} aktif (%${Math.round(ratio * 100)}). Veri bozulması şüphesi — iptal atlandı.`,
        };
    }

    return { safe: true };
}

// ============================================================
// FAZ 2 — Kullanıcı bazlı iptal kararı (saf fonksiyon, DB'siz, test edilebilir)
// ============================================================

// Bir kullanıcının, bir sync sonrası maçındaki durumu:
//  - KEPT        : ismi hâlâ atandığı satırın kadrosunda → hiçbir şey yapma
//  - ROW_SHIFTED : ismi aynı maçın (aynı contentKey) BAŞKA bir aktif satırında →
//                  federasyon kadroyu kademeli doldurmuş, kullanıcı maçta ama satırı değişmiş.
//                  Atama yeni satıra taşınır, eski satır (kimse kalmazsa) iptal edilir.
//  - CANCELLED   : ismi bu maçın HİÇBİR aktif satırında yok → gerçek iade
//  - MOVED       : maç (contentKey) bu dosyada yok ama başka aktif dosyada var → arşive taşınma, sessiz
//  - EXPIRED_WINDOW : maç BAŞLAMIŞ/oynanmış (tarih+saat, İstanbul) ve kişi dosyada/kadroda
//                  artık görünmüyor → iptal SAYILMAZ, atama silinmez, bildirim gitmez
//                  (federasyon oynanan maçı arşive taşıyor, 2026-10-26).
export type AssignmentOutcomeKind = "KEPT" | "ROW_SHIFTED" | "CANCELLED" | "MOVED" | "EXPIRED_WINDOW";

export interface AssignmentDecisionInput {
    // İptal kontrolü yapılacak mevcut atamalar (DB'den gelir)
    assignments: {
        userId: number;
        nameInSpreadsheet: string;
        // Atama sahibinin profil adı-soyadı (nameMatches simetrisi için).
        // Bilinmiyorsa boş bırakılır, o zaman sadece ham eşitliğe düşülür.
        firstName?: string;
        lastName?: string;
        match: { id: number; contentKey: string | null; macAdi: string; tarih: string; saat?: string | null };
    }[];
    // contentKey → o maça ait TÜM aktif ParsedMatch satırları (id + parse edilmiş MatchData).
    // Aynı contentKey'den birden fazla satır olabilir (kademeli doldurma / dosya revizyonu) — hepsi burada.
    // Satırın matchKey'i de taşınır: "bu satır dosyanın ŞU ANKİ hâlinde var mı"
    // sorusunu ancak bununla cevaplayabiliyoruz (bkz. currentFileMatchKeys).
    activeRowsByContentKey: Map<string, { id: number; matchKey?: string; data: MatchData }[]>;
    // Şu an İŞLENEN dosyada bulunan contentKey'ler. Bir atamanın contentKey'i burada yoksa,
    // maç bu dosyadan çıkmış demektir — ya iade edilmiş ya da başka dosyaya taşınmış.
    currentFileContentKeys: Set<string>;
    // Bu dosyada bulunmayan ama başka aktif dosyada bulunan contentKey'ler (arşive/revizyona taşınma).
    movedContentKeys: Set<string>;
    // Dosyanın ŞU ANKİ hâlinde fiilen bulunan satırların matchKey'leri. matchKey kadroyu
    // da hashlediği için bu küme "federasyonun en son yazdığı kadro hangi satır" sorusunun
    // tek güvenilir cevabı. Verilmezse eski (yalnızca kalabalığa bakan) davranışa düşülür.
    currentFileMatchKeys?: Set<string>;
    // "Şimdi" — maçın başlayıp başlamadığını belirlemek için (testlerde sabitlenir).
    now?: Date;
}

export interface AssignmentDecision {
    userId: number;
    kind: AssignmentOutcomeKind;
    fromMatchId: number;          // kullanıcının şu anki atandığı satır
    toMatchId?: number;           // ROW_SHIFTED ise taşınacağı hedef satır
    macAdi: string;
    tarih: string;
    saat?: string | null;
    contentKey: string | null;
}

// Bir ismin, verilen bir MatchData'nın 6 personel listesinden herhangi birinde olup olmadığı.
// Önce ham (trim+lowerCase) eşitlik denenir; tutmazsa fuzzy nameMatches() (atama tarafıyla simetri).
function personIsInMatch(
    nameInSpreadsheet: string,
    firstName: string | undefined,
    lastName: string | undefined,
    m: MatchData
): boolean {
    const everyone = [
        ...m.hakemler,
        ...m.masa_gorevlileri,
        ...m.saglikcilar,
        ...m.istatistikciler,
        ...m.gozlemciler,
        ...m.sahaKomiserleri,
    ];
    const target = nameInSpreadsheet.trim().toLowerCase();
    for (const n of everyone) {
        if (n.trim().toLowerCase() === target) return true;
    }
    // Ham eşitlik tutmadı — atama fuzzy kurulmuş olabilir (isim sırası / tek harf hatası).
    if (firstName && lastName) {
        for (const n of everyone) {
            if (nameMatches(n, firstName, lastName)) return true;
        }
    }
    return false;
}

// NOTIFY_DRY_RUN=1 → hiçbir DB yazması ve hiçbir push yapılmaz; kararlar sadece loglanır.
// Canlıya almadan önce bir sync turunun ne yapacağını güvenle görmek için.
const DRY_RUN = process.env.NOTIFY_DRY_RUN === "1";

export function decideAssignmentOutcomes(input: AssignmentDecisionInput): AssignmentDecision[] {
    const decisions: AssignmentDecision[] = [];

    for (const a of input.assignments) {
        const contentKey = a.match.contentKey;
        const base = {
            userId: a.userId,
            fromMatchId: a.match.id,
            macAdi: a.match.macAdi,
            tarih: a.match.tarih,
            saat: a.match.saat ?? null,
            contentKey,
        };
        // Maç başladıysa (oynandıysa) hiçbir koşulda "iptal" kararı verilmez.
        const started = isMatchStarted(a.match.tarih, a.match.saat, input.now ?? new Date());

        // Geçiş dönemi kaydı — contentKey yoksa dokunma (eski davranış)
        if (!contentKey) {
            decisions.push({ ...base, kind: "KEPT" });
            continue;
        }

        // Maç, ŞU AN işlenen dosyada artık yok mu? (kadro kademeli dolduruluyorsa yeni satır
        // yine bu dosyada olur — o durumda buraya girmez.)
        if (!input.currentFileContentKeys.has(contentKey)) {
            if (input.movedContentKeys.has(contentKey)) {
                // Başka aktif dosyada var → arşive / revizyon dosyasına taşınmış, sessiz
                decisions.push({ ...base, kind: "MOVED" });
            } else if (started) {
                // Oynanmış maç dosyadan kalktı → federasyon arşive taşıdı (veya kayan
                // pencere dosyası, 2026-10-06). İptal sayılmaz, dokunma. Eskiden burada
                // sadece UTC GÜN karşılaştırması vardı: aynı gün oynanmış maç ve TRT
                // gece yarısından sonra (UTC hâlâ önceki gün) kalkan maç "iptal" push'u
                // alıyordu (2026-10-26 şikayeti).
                decisions.push({ ...base, kind: "EXPIRED_WINDOW" });
            } else {
                // Gelecek tarihli bir maç hiçbir aktif dosyada yok → gerçek iade
                decisions.push({ ...base, kind: "CANCELLED" });
            }
            continue;
        }

        const activeRows = input.activeRowsByContentKey.get(contentKey) ?? [];

        if (activeRows.length === 0) {
            // Bu dosyada contentKey görünüyor ama aktif ParsedMatch satırı yok — teorik
            // olarak olmamalı; güvenli tarafta iptal sayma, dokunma.
            decisions.push({ ...base, kind: "KEPT" });
            continue;
        }

        const personCount = (d: MatchData) =>
            d.hakemler.length + d.masa_gorevlileri.length + d.saglikcilar.length +
            d.istatistikciler.length + d.gozlemciler.length + d.sahaKomiserleri.length;

        // Federasyonun son hâli = DOSYADA ŞU AN BULUNAN satır. Eskiden kanonik satır
        // sadece "kadrosu en kalabalık aktif satır" olarak seçiliyordu; bir hakem
        // DEĞİŞTİRİLDİĞİNDE (çıkarılan yerine başkası yazıldığında) iki satırın kişi
        // sayısı eşit kalıyor, `>` karşılaştırması eşitlikte ilk satırı koruduğu için
        // DB'den önce gelen ESKİ (artık dosyada olmayan) satır kanonik sayılıyordu.
        // Sonuç: federasyonun yeni kadrosu "Kadro güncellendi" diye iptal ediliyor,
        // çıkarılan kişi eski satırda sonsuza dek KEPT kalıyordu — yani iade ettiği maç
        // ekranında durmaya devam ediyordu (27 satır, 2026-10-05'te tespit edildi).
        const rowsInFile = input.currentFileMatchKeys && input.currentFileMatchKeys.size > 0
            ? activeRows.filter(r => r.matchKey && input.currentFileMatchKeys!.has(r.matchKey))
            : [];
        const pool = rowsInFile.length > 0 ? rowsInFile : activeRows;

        // Aynı havuzda hâlâ birden fazla satır varsa (kadro kademeli dolduruluyor) en
        // kalabalığı; kişi sayısı da eşitse DAHA YENİ satır (büyük id) kazanır.
        const canonical = pool.reduce((best, r) => {
            const diff = personCount(r.data) - personCount(best.data);
            if (diff > 0) return r;
            if (diff === 0 && r.id > best.id) return r;
            return best;
        });
        const inCanonical = personIsInMatch(a.nameInSpreadsheet, a.firstName, a.lastName, canonical.data);

        if (inCanonical) {
            // Kullanıcı kanonik (son) kadroda var.
            if (a.match.id === canonical.id) {
                decisions.push({ ...base, kind: "KEPT" });
            } else {
                // Eski / yanlış satırda kayıtlı → kanonik satıra taşı (kademeli doldurma / mükerrer)
                decisions.push({ ...base, kind: "ROW_SHIFTED", toMatchId: canonical.id });
            }
            continue;
        }

        // Maç oynandıysa kadrodan sonradan düşen isim iade değildir — dokunma.
        if (started) {
            decisions.push({ ...base, kind: "EXPIRED_WINDOW" });
            continue;
        }

        // Kullanıcı kanonik (son) kadroda YOK → federasyon çıkarmış / hiç eklememiş → gerçek iade.
        // (Eski/eksik bir satırda ismi hâlâ görünüyor olabilir ama son kadro esas alınır.)
        decisions.push({ ...base, kind: "CANCELLED" });
    }

    return decisions;
}

export interface CancellationScanResult {
    cancelled: CancelledMatchInfo[];
    shifted: ShiftedAssignmentInfo[];
}

// Verilen contentKey'lerin TÜM aktif satırları (eski sorgunun birebir sonucu):
// `{ matchKey, driveFileId, ...MATCH_DATA_SELECT }`. SUPA-EGRESS (2026-12-11): önce sadece parmak
// izleri okunur; bu turda bu dosyadan yazılmış ve parmak izi bellekteki satırla birebir aynı olan
// satırın verisi bellekten alınır, diğerleri DB'den tam okunur (bkz. lib/active-row-reuse.ts).
// `sezon` verilmezse (eski çağıran) doğrudan tam okuma yapılır. `client` sadece test içindir
// (DB istemcisi sahtesiyle sıra/geri düşme kuralları kilitlenir); üretimde hep `db`.
export type ActiveRowsClient = Pick<typeof db, "$queryRawUnsafe"> & { parsedMatch: Pick<typeof db.parsedMatch, "findMany"> };
export async function loadActiveRowsForContentKeys(
    contentKeys: string[],
    driveFileDbId: number,
    currentMatches: MatchData[],
    sezon: string | undefined,
    client: ActiveRowsClient = db,
): Promise<({ matchKey: string; driveFileId: number | null; id: number; contentKey: string | null } & MatchDataRow)[]> {
    const fullSelect = { matchKey: true, driveFileId: true, ...MATCH_DATA_SELECT } as const;
    if (sezon === undefined) {
        return client.parsedMatch.findMany({
            where: { contentKey: { in: contentKeys }, cancelledAt: null },
            select: fullSelect,
        });
    }

    const fpRows = await client.$queryRawUnsafe<FingerprintRow[]>(
        `SELECT id, "matchKey", "driveFileId", "contentKey", ${FINGERPRINT_SQL} AS fp
         FROM parsed_matches WHERE "contentKey" = ANY($1::text[]) AND "cancelledAt" IS NULL`,
        contentKeys,
    );

    // Bellekteki adaylar: bu dosyanın bu turda yazılan satırları (aynı matchKey'li birden çok
    // satır olabilir — parmak izi hangisine uyuyorsa o).
    const memoryByMatchKey = new Map<string, MatchDataRow[]>();
    for (const m of currentMatches) {
        const row = toParsedMatchRow(m, driveFileDbId, sezon);
        const arr = memoryByMatchKey.get(row.matchKey) ?? [];
        arr.push(row);
        memoryByMatchKey.set(row.matchKey, arr);
    }

    const { resolved, fetchIds } = planActiveRowReuse(fpRows, memoryByMatchKey);
    const fetched = fetchIds.length > 0
        ? await client.parsedMatch.findMany({ where: { id: { in: fetchIds } }, select: fullSelect })
        : [];
    const fetchedById = new Map(fetched.map(r => [r.id, r]));

    const out: ({ matchKey: string; driveFileId: number | null; id: number; contentKey: string | null } & MatchDataRow)[] = [];
    for (let i = 0; i < fpRows.length; i++) {
        const r = resolved[i] ?? fetchedById.get(fpRows[i].id);
        // İki sorgu arasında satır silinmişse atlanır (eski tek sorguda da görünmezdi).
        if (r) out.push(r);
    }
    logger.info("İptal tespiti aktif satırlar", { toplam: fpRows.length, bellekten: fpRows.length - fetchIds.length, dbden: fetchIds.length });
    return out;
}

// İptal tespitinde aktif satırları tam okunması gereken contentKey'ler. `decideAssignmentOutcomes`
// satır verisini (activeRowsByContentKey / activeRowDataById) SADECE iki durumda okur:
//  1) contentKey şu anki dosyada → kanonik satır / ROW_SHIFTED (maç başlamış olsa da),
//  2) dosyada yok ve maç BAŞLAMAMIŞ → CANCELLED olabilir, bildirim metni `matchData` ister.
// Dosyada olmayan BAŞLAMIŞ maç her zaman MOVED / EXPIRED_WINDOW olur, verisi okunmaz — eskiden
// bu geçmiş maçların tüm satırları her turda boşuna okunuyordu (dosya 4: 329 satırın 305'i).
// "Başladı" zamanla sadece false→true döner; burada başlamış sayılan, kararda da başlamış sayılır.
export function contentKeysNeedingRows(
    matches: { contentKey: string | null; tarih: string; saat: string | null }[],
    currentContentKeys: Set<string>,
    now: Date = new Date(),
): string[] {
    const out = new Set<string>();
    for (const m of matches) {
        if (!m.contentKey) continue;
        if (currentContentKeys.has(m.contentKey) || !isMatchStarted(m.tarih, m.saat, now)) out.add(m.contentKey);
    }
    return [...out];
}

export async function detectAndMarkCancelledMatches(
    driveFileDbId: number,
    currentMatches: MatchData[],
    sezon?: string
): Promise<CancellationScanResult> {
    // Bu dosyadaki maçların contentKey'leri (arşive taşınma kontrolü için) ve
    // matchKey'leri (kadro dahil — hangi satırın güncel olduğunu seçmek için).
    const currentContentKeys = new Set<string>();
    const currentMatchKeys = new Set<string>();
    for (const m of currentMatches) {
        currentContentKeys.add(computeContentKey(m));
        currentMatchKeys.add(computeMatchKey(m));
    }

    // Bu dosyaya atanmış, henüz iptal edilmemiş kullanıcı atamalarını al —
    // atama sahibinin profil adı-soyadı da çekilir (nameMatches simetrisi, KN-3).
    const existingAssignments = await db.userMatchAssignment.findMany({
        where: {
            match: {
                driveFileId: driveFileDbId,
                cancelledAt: null,
            },
        },
        select: {
            userId: true,
            nameInSpreadsheet: true,
            match: {
                select: {
                    id: true,
                    matchKey: true,
                    contentKey: true,
                    macAdi: true,
                    tarih: true,
                    saat: true,
                },
            },
            user: {
                select: {
                    referee: { select: { firstName: true, lastName: true } },
                    official: { select: { firstName: true, lastName: true } },
                },
            },
        },
    });

    if (existingAssignments.length === 0) {
        return { cancelled: [], shifted: [] };
    }

    // Bu atamaların dokunduğu tüm contentKey'ler için, o maça ait TÜM aktif ParsedMatch
    // satırlarını çek (kademeli doldurma sonucu bir maç birden fazla satır olabilir).
    // SUPA-EGRESS (2026-12-11): sadece kararın gerçekten okuduğu contentKey'ler (bkz. contentKeysNeedingRows).
    const touchedContentKeys = contentKeysNeedingRows(existingAssignments.map(a => a.match), currentContentKeys);

    const activeRowsRaw = touchedContentKeys.length > 0
        ? await loadActiveRowsForContentKeys(touchedContentKeys, driveFileDbId, currentMatches, sezon)
        : [];

    const rowToMatchData = parsedRowToMatchData;

    // contentKey → o maça ait tüm aktif satırlar { id, data }
    const activeRowsByContentKey = new Map<string, { id: number; matchKey?: string; data: MatchData }[]>();
    for (const r of activeRowsRaw) {
        if (!r.contentKey) continue;
        const arr = activeRowsByContentKey.get(r.contentKey) ?? [];
        arr.push({ id: r.id, matchKey: r.matchKey, data: rowToMatchData(r) });
        activeRowsByContentKey.set(r.contentKey, arr);
    }
    const activeRowDataById = new Map<number, MatchData>(activeRowsRaw.map(r => [r.id, rowToMatchData(r)]));

    // Bu dosyada bulunamayan maçlar başka aktif dosyaya (arşive) taşınmış mı?
    const missingContentKeys = [
        ...new Set(
            existingAssignments
                .map(a => a.match.contentKey)
                .filter((ck): ck is string => !!ck && !currentContentKeys.has(ck))
        ),
    ];
    const movedElsewhere = missingContentKeys.length > 0
        ? await db.parsedMatch.findMany({
              where: {
                  contentKey: { in: missingContentKeys },
                  cancelledAt: null,
                  driveFileId: { not: driveFileDbId },
              },
              select: { contentKey: true },
          })
        : [];
    const movedContentKeys = new Set(
        movedElsewhere.map((m: { contentKey: string | null }) => m.contentKey).filter((c): c is string => !!c)
    );

    // --- SAF KARAR ---
    const decisions = decideAssignmentOutcomes({
        assignments: existingAssignments.map(a => ({
            userId: a.userId,
            nameInSpreadsheet: a.nameInSpreadsheet,
            firstName: a.user?.referee?.firstName ?? a.user?.official?.firstName,
            lastName: a.user?.referee?.lastName ?? a.user?.official?.lastName,
            match: a.match,
        })),
        activeRowsByContentKey,
        currentFileContentKeys: currentContentKeys,
        movedContentKeys,
        currentFileMatchKeys: currentMatchKeys,
    });

    // --- UYGULAMA ---

    // 1) Gerçek iptaller — matchId bazında grupla
    const cancelledMap = new Map<number, CancelledMatchInfo>();
    const matchMetaById = new Map(existingAssignments.map(a => [a.match.id, a.match]));

    for (const d of decisions) {
        if (d.kind !== "CANCELLED") continue;
        const meta = matchMetaById.get(d.fromMatchId)!;
        if (!cancelledMap.has(d.fromMatchId)) {
            cancelledMap.set(d.fromMatchId, {
                matchId: meta.id, matchKey: meta.matchKey, macAdi: meta.macAdi,
                tarih: meta.tarih, saat: meta.saat, affectedUserIds: [], contentKey: meta.contentKey,
                matchData: activeRowDataById.get(meta.id) ?? null,
            });
        }
        cancelledMap.get(d.fromMatchId)!.affectedUserIds.push(d.userId);
    }
    const cancelled = [...cancelledMap.values()];

    // FAZ 1 sigortası — anormal toplu iptalde hiçbir şey yazma
    const candidateCount = cancelled.reduce((s, c) => s + c.affectedUserIds.length, 0);
    const safety = evaluateCancellationSafety(candidateCount, existingAssignments.length);
    if (!safety.safe) {
        logger.error("Toplu iptal engellendi (FAZ 1 sigortası)", {
            driveFileDbId, candidateCount,
            totalActiveAssignmentsInFile: existingAssignments.length,
            affectedMatchCount: cancelled.length, reason: safety.reason,
        });
        return { cancelled: [], shifted: [] };
    }

    // 2) Kademeli doldurma → atamaları hedef satıra taşı
    const shifted: ShiftedAssignmentInfo[] = [];
    const shiftDecisions = decisions.filter(d => d.kind === "ROW_SHIFTED" && d.toMatchId);
    // Kişi bazında paralel (2026-12-08; eskiden tüm taşımalar sırayla — büyük turda dakikalar
    // sürüp 10 dk zaman aşımına düşüyordu). Aynı kişinin taşımaları KENDİ İÇİNDE eski sırayla
    // yapılır (aynı hedef satıra iki taşıma → çift atama kontrolü çakışmasın); farklı kişilerin
    // kayıtları (userId+matchId tekil) birbirine değmez. 5 kişi aynı anda = DB havuz limiti.
    // Sonuç listesi kararların ORİJİNAL sırasıyla kurulur; taşıma mantığı değişmedi.
    const SHIFT_BATCH = 5;
    const results = await runPerKeyInBatches(shiftDecisions, d => d.userId, SHIFT_BATCH,
        async (d): Promise<ShiftedAssignmentInfo | undefined> => {
            try {
                if (!DRY_RUN) {
                    // Hedef satırda bu kullanıcının zaten bir ataması varsa (çift atama) —
                    // eskisini sil, yenisini bırak. Yoksa eskiyi hedefe taşı.
                    const dupe = await db.userMatchAssignment.findUnique({
                        where: { userId_matchId: { userId: d.userId, matchId: d.toMatchId! } },
                        select: { id: true, paidAt: true },
                    });
                    if (dupe) {
                        // Eski satır silinirken kullanıcının "ödendi" işareti kaybolmasın
                        // (2026-09-30) — hedef satırda işaret yoksa eskisinden taşınır.
                        const stale = await db.userMatchAssignment.findUnique({
                            where: { userId_matchId: { userId: d.userId, matchId: d.fromMatchId } },
                            select: { paidAt: true },
                        });
                        if (!dupe.paidAt && stale?.paidAt) {
                            await db.userMatchAssignment.update({
                                where: { userId_matchId: { userId: d.userId, matchId: d.toMatchId! } },
                                data: { paidAt: stale.paidAt },
                            });
                        }
                        await db.userMatchAssignment.delete({
                            where: { userId_matchId: { userId: d.userId, matchId: d.fromMatchId } },
                        });
                    } else {
                        await db.userMatchAssignment.update({
                            where: { userId_matchId: { userId: d.userId, matchId: d.fromMatchId } },
                            data: { matchId: d.toMatchId! },
                        });
                    }
                }
                return {
                    userId: d.userId, macAdi: d.macAdi, tarih: d.tarih, saat: d.saat, contentKey: d.contentKey,
                    oldMatchData: activeRowDataById.get(d.fromMatchId) ?? null,
                    newMatchData: activeRowDataById.get(d.toMatchId!) ?? null,
                };
            } catch (err: any) {
                logger.error("Atama taşıma hatası (ROW_SHIFTED)", {
                    userId: d.userId, fromMatchId: d.fromMatchId, toMatchId: d.toMatchId, error: err?.message,
                });
                return undefined;
            }
        });
    for (const r of results) if (r) shifted.push(r);

    // 2.5) Gerçek iptaller → CANCELLED kararı verilen UserMatchAssignment satırları
    // silinir. Bu adım eskiden eksikti: aşağıdaki "hâlâ atama var mı" sayımı (3),
    // silinmemiş bu satırı görüp eski ParsedMatch satırını asla boşalmış saymıyordu
    // — sonuç olarak çıkarılan kişi hem eski satırda hem `cancelledAt: null` olarak
    // sonsuza dek aktif kalıyordu (DRY_RUN simülasyonu bu satırları zaten "yok"
    // sayıyordu, canlı moddaki asıl silme adımı unutulmuştu).
    if (!DRY_RUN) {
        for (const d of decisions.filter(d => d.kind === "CANCELLED")) {
            try {
                await db.userMatchAssignment.delete({
                    where: { userId_matchId: { userId: d.userId, matchId: d.fromMatchId } },
                });
            } catch (err: any) {
                logger.error("İptal edilen atama silinemedi (CANCELLED)", {
                    userId: d.userId, matchId: d.fromMatchId, error: err?.message,
                });
            }
        }
    }

    // 3) İptal edilecek satırları işaretle. Bir satır ancak ÜZERİNDE HİÇ aktif atama
    // kalmadıysa iptal edilir — böylece maçta kalan kişiler maçını kaybetmez.
    // (a) Gerçek iade satırları
    // (b) Kademeli doldurmada boşalan eski satırlar
    const candidateRowIds = new Set<number>([
        ...cancelled.map(c => c.matchId),
        ...shiftDecisions.map(d => d.fromMatchId),
    ]);

    // Canlıda aday satırların atama sayısı TEK sorguda okunur (2026-12-08; eskiden satır başına
    // bir count — büyük turda dakikalar sürüp 10 dk zaman aşımına yol açıyordu). Okuma, taşıma
    // ve silmelerden SONRA yapılır (eskisiyle aynı an); sonuç birebir aynı: atama sayısı > 0.
    const rowsWithAssignments = new Set<number>();
    if (!DRY_RUN && candidateRowIds.size > 0) {
        const grouped = await db.userMatchAssignment.groupBy({
            by: ["matchId"],
            where: { matchId: { in: [...candidateRowIds] } },
        });
        for (const g of grouped as { matchId: number }[]) rowsWithAssignments.add(g.matchId);
    }

    const rowsToCancel: { id: number; reason: string }[] = [];
    for (const rowId of candidateRowIds) {
        // DRY_RUN'da taşıma yapılmadığı için count gerçekçi olmaz — kararı decisions'tan türet.
        const stillHasAssignments = DRY_RUN
            ? decisions.some(d =>
                (d.kind === "KEPT" && d.fromMatchId === rowId) ||
                (d.kind === "ROW_SHIFTED" && d.toMatchId === rowId))
            : rowsWithAssignments.has(rowId);

        if (!stillHasAssignments) {
            const isRealCancellation = cancelledMap.has(rowId) &&
                !shiftDecisions.some(d => d.fromMatchId === rowId);
            rowsToCancel.push({
                id: rowId,
                reason: isRealCancellation ? "Hakem listesinden çıkarıldı" : "Kadro güncellendi",
            });
        }
    }

    // Sebep başına tek toplu yazma (2026-12-08; eskiden satır başına bir update). Alanlar aynı.
    if (!DRY_RUN) {
        const idsByReason = new Map<string, number[]>();
        for (const r of rowsToCancel) {
            const list = idsByReason.get(r.reason) ?? [];
            list.push(r.id);
            idsByReason.set(r.reason, list);
        }
        const cancelledAt = new Date();
        for (const [reason, ids] of idsByReason) {
            await db.parsedMatch.updateMany({
                where: { id: { in: ids } },
                data: { cancelledAt, cancelReason: reason },
            });
        }
    }

    if (rowsToCancel.length > 0 || shifted.length > 0) {
        logger.info(DRY_RUN ? "İptal taraması (DRY_RUN — DB'ye yazılmadı)" : "İptal taraması tamamlandı", {
            gercekIptalMac: cancelled.length,
            iptalIsaretlenenSatir: rowsToCancel.length,
            tasinanAtama: shifted.length,
        });
    }

    // Gerçek iptallerden, satırı fiilen iptal edilmiş olanları döndür (bildirim bunlar için gider).
    // Satırında hâlâ atama kalanları (başka kullanıcılar duruyor) bildirim listesinden çıkar —
    // ama o kullanıcı için yine de "iade" bilgisi gerekli, o yüzden affectedUserIds korunur.
    return { cancelled, shifted };
}

// DOSYADAN KALKAN SATIRLAR (2026-10-25, web Atamalar sayfasında yakalandı): federasyon
// bir maçı Excel'den siler veya başka güne taşırsa eski satır DB'de aktif kalıyordu
// (detectAndMarkCancelledMatches yalnızca ATAMASI olan satırlara bakar). Boş hakemli
// bu "hayalet" satırlar web'in öneri motoruna atanacak maç gibi giriyordu.
//
// Sadece GÜVENLİ olanlar iptal edilir:
//  - satırın üzerinde hiç UserMatchAssignment yok (atamalı satırlar iade akışında),
//  - tarihi bugünden ileride (geçmiş/sezon kesimi öncesi satırlar filtreyle düştüğü
//    için dosyada "yok" görünür — onlara dokunulmaz), tarihsiz satırlara dokunulmaz,
//  - kalkan satır sayısı dosyanın gelecekteki aktif satırlarının yarısını geçmiyor
//    (geçerse bir sekme okunamamış olabilir → hiçbir şey yapılmaz, uyarı loglanır).
// Satır dosyaya geri dönerse upsertParsedMatches iptali zaten geri açar.
export const MISSING_ROW_MAX_RATIO = 0.5;

export function pickRowsMissingFromFile(
    activeFutureRows: { id: number; matchKey: string; hasAssignments: boolean }[],
    currentKeys: Set<string>
): { status: "ok"; ids: number[] } | { status: "skipped"; reason: string } {
    const missing = activeFutureRows.filter(r => !currentKeys.has(r.matchKey));
    if (missing.length === 0) return { status: "ok", ids: [] };
    if (missing.length > activeFutureRows.length * MISSING_ROW_MAX_RATIO) {
        return { status: "skipped", reason: `${missing.length}/${activeFutureRows.length} satır dosyada yok — eşik aşıldı` };
    }
    return { status: "ok", ids: missing.filter(r => !r.hasAssignments).map(r => r.id) };
}

export async function cancelRowsMissingFromFile(driveFileDbId: number, matches: MatchData[]): Promise<number> {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const rows = await db.parsedMatch.findMany({
        where: { driveFileId: driveFileDbId, cancelledAt: null, tarihDate: { gte: today } },
        select: { id: true, matchKey: true, _count: { select: { userAssignments: true } } },
    });
    const decision = pickRowsMissingFromFile(
        rows.map((r: { id: number; matchKey: string; _count: { userAssignments: number } }) =>
            ({ id: r.id, matchKey: r.matchKey, hasAssignments: r._count.userAssignments > 0 })),
        new Set(matches.map(computeMatchKey))
    );
    if (decision.status === "skipped") {
        logger.warn("Dosyadan kalkan satır temizliği atlandı", { driveFileDbId, reason: decision.reason });
        return 0;
    }
    if (decision.ids.length === 0) return 0;
    if (DRY_RUN) {
        logger.info("Dosyadan kalkan satırlar (DRY_RUN — yazılmadı)", { driveFileDbId, ids: decision.ids.slice(0, 20) });
        return 0;
    }
    await db.parsedMatch.updateMany({
        where: { id: { in: decision.ids }, cancelledAt: null },
        data: { cancelledAt: new Date(), cancelReason: "Dosyadan kaldırıldı" },
    });
    logger.info("Dosyadan kalkan satırlar iptal edildi", { driveFileDbId, count: decision.ids.length });
    return decision.ids.length;
}

// İptal edilen maçlar için SADECE yöneticinin göreceği iz kaydı (web Loglar → audit_logs).
// Kişiye "Maç Atamanız İptal Edildi" push'u ve "Maç İadesi" duyurusu GÖNDERİLMEZ
// (kullanıcı kararı 2026-11-30: kafa karışıklığı yaratıyordu). Geri getirilmez.
export async function logCancelledMatches(
    cancelledMatches: CancelledMatchInfo[]
): Promise<void> {
    for (const match of cancelledMatches) {
        if (match.affectedUserIds.length === 0) continue;
        // Log yazılamazsa senkronu düşürmüyoruz.
        try {
            await db.auditLog.create({
                data: {
                    userId: null,
                    action: "MATCH_CANCELLATION_NOTICE",
                    details: `${match.tarih} ${match.macAdi} — ${match.affectedUserIds.length} kişinin görevi kaldırıldı, bildirim gönderilmedi (kullanıcılar: ${match.affectedUserIds.join(",")})`,
                },
            });
        } catch (err: any) {
            logger.warn("İptal log kaydı yazılamadı", { macAdi: match.macAdi, error: err?.message });
        }
    }
}
