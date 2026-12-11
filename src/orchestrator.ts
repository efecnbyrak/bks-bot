import { findAllSpreadsheets } from "./lib/google-drive";
import { parseWorkbook } from "./lib/match-parser";
import { detectChanges } from "./change-detector";
import { isArchiveOfActiveSeason } from "./lib/archive-filter";
import {
    upsertDriveFile,
    upsertParsedMatches,
    writeSyncLog,
    acquireLock,
    releaseLock,
    detectAndMarkCancelledMatches,
    cancelRowsMissingFromFile,
    CancelledMatchInfo,
    ShiftedAssignmentInfo,
    parseTarihDate,
} from "./db-writer";
import { buildUserAssignments, NewAssignmentInfo } from "./user-matcher";
import { getFolderConfig, getFolderIdString, getSyncMode, isForceSync, getSeasonKeyForFolder, getSeasonCutoffDate, resolveCurrentSeasonKey } from "./config";
import { logger } from "./logger";
import { db } from "./db";

export interface RunSyncResult {
    newAssignments: NewAssignmentInfo[];
    cancellations: CancelledMatchInfo[];
    shifted: ShiftedAssignmentInfo[];
}

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return await fn();
        } catch (err: any) {
            const isTransient =
                err?.code === 429 ||
                (typeof err?.code === "number" && err.code >= 500) ||
                err?.message?.includes("quota") ||
                err?.message?.includes("ECONNRESET");

            if (attempt === maxAttempts || !isTransient) throw err;

            const delayMs = 2000 * Math.pow(2, attempt - 1);
            logger.warn(`Deneme ${attempt} başarısız, ${delayMs}ms sonra tekrar`, { error: err.message });
            await new Promise(r => setTimeout(r, delayMs));
        }
    }
    throw new Error("Unreachable");
}

// İki sync arasında en az bu kadar saniye olmalı (bkz. runSync içindeki açıklama).
const MIN_SYNC_INTERVAL_SEC = 50;

export async function runSync(folderKey: string): Promise<RunSyncResult> {
    const runResult: RunSyncResult = { newAssignments: [], cancellations: [], shifted: [] };

    // Verify DB is reachable before doing anything — throws on connection failure
    try {
        await db.$queryRaw`SELECT 1`;
    } catch (err: any) {
        const msg: string = err?.message ?? "";
        logger.warn("DB bağlantısı kurulamadı — sync atlandı", { error: msg });
        throw err; // index.ts'deki isDbConnError handler'ı yakalar
    }

    const startedAt = new Date();
    const startMs = Date.now();
    const errors: string[] = [];

    // Asgari aralık: son başarılı sync'ten beri MIN_SYNC_INTERVAL_SEC geçmediyse atla.
    // 2026-10-26'ya kadar burada rastgele [5,10) dk bekleme vardı — tetikleyici 5 dk'da
    // bir geldiği için maç bildirimleri 5-15 dk gecikiyordu. Bildirimlerin ~1-3 dk içinde
    // gelmesi için tetikleyici 1 dk'ya indirildi; bu kısa sınır sadece art arda gelen
    // iki tetiklemenin aynı işi iki kez yapmasını önler (eşzamanlılığı ayrıca kilit
    // ve workflow'daki `concurrency` grubu engelliyor). FORCE_SYNC=true ise atlanmaz.
    const syncState = await db.workerSyncState.findUnique({ where: { folderKey } });
    if (syncState?.lastSuccessAt && !isForceSync()) {
        const elapsedSec = (Date.now() - syncState.lastSuccessAt.getTime()) / 1000;
        if (elapsedSec < MIN_SYNC_INTERVAL_SEC) {
            logger.info("Asgari aralık dolmadı — sync atlandı", {
                folderKey,
                elapsedSec: Math.round(elapsedSec),
                requiredSec: MIN_SYNC_INTERVAL_SEC,
            });
            return runResult;
        }
    }

    const locked = await acquireLock(folderKey);
    if (!locked) {
        logger.warn("Sync atlandı — klasör kilitli", { folderKey });
        return runResult;
    }

    let filesChecked = 0;
    let filesChanged = 0;
    let matchesUpserted = 0;
    let assignmentsBuilt = 0;
    let success = false;

    try {
        const cfg = getFolderConfig(folderKey);
        const folderIdStr = getFolderIdString(folderKey);
        const forceAll = getSyncMode() === "archive-full";

        logger.info("Sync başlıyor", { folderKey, maxDepth: cfg.maxDepth, forceAll });

        // 1. Drive'dan dosya listesini al
        const { files, errors: driveErrors } = await withRetry(() =>
            findAllSpreadsheets([folderIdStr], cfg.maxDepth)
        );

        errors.push(...driveErrors);
        filesChecked = files.length;

        logger.info("Drive tarama tamamlandı", { folderKey, filesFound: files.length, driveErrors: driveErrors.length });

        if (files.length === 0) {
            logger.warn("Hiç dosya bulunamadı", { folderKey });
            success = true;
            return runResult;
        }

        // Aktif sezonun ARŞİV kopyaları değişiklik tespitine HİÇ girmez (2026-12-01): işlenmedikleri için
        // DB kaydı yok, change-detector her turda "yeni dosya" sayıp filesChanged'ı şişiriyor ve
        // gereksiz ExcelJS yüklemesi/log üretiyordu. Maç/atama yazımı zaten bu dosyalardan yapılmıyordu.
        const activeSeasonKey = await resolveCurrentSeasonKey();
        const folderSeasonKey = getSeasonKeyForFolder(folderKey);
        const candidates = files.filter(f => !isArchiveOfActiveSeason(f.name, folderSeasonKey, activeSeasonKey));

        // 2. Değişen dosyaları tespit et
        const { toProcess } = await detectChanges(candidates, forceAll);
        filesChanged = toProcess.length;

        if (toProcess.length === 0) {
            logger.info("Değişen dosya yok — tamamlandı", { folderKey });
            success = true;
            return runResult;
        }

        // 3. Değişen dosyaları indir, parse et, DB'ye yaz
        // Lazy-load ExcelJS only when there are files to process
        const { default: ExcelJSRuntime } = await import("exceljs");

        // AKTİF SEZONUN ARŞİV KOPYASI ATLANIR (2026-10-01).
        // Federasyon, içinde bulunduğumuz sezonun bir "ARŞİV ..." kopyasını da arşiv
        // klasöründe tutuyor. Canlı dosya güncel klasörde zaten var; arşiv kopyası
        // elle başlatılan `SYNC_MODE=archive-full` turunda çekilince aynı maçlar ikinci
        // kez yazılıyor ve o kopyanın sütun düzeni farklı olduğu için ayrıştırılamayan
        // çöp satırlar üretiyordu. Geçmiş sezonların arşivleri etkilenmez.

        for (const file of toProcess) {
            try {
                if (isArchiveOfActiveSeason(file.name, folderSeasonKey, activeSeasonKey)) {
                    logger.info("Aktif sezonun ARŞİV kopyası atlandı (canlı dosya güncel klasörde)", {
                        fileName: file.name, seasonKey: folderSeasonKey,
                    });
                    continue;
                }

                logger.info("Dosya işleniyor", { fileName: file.name, fileId: file.id });

                const buffer = await withRetry(() =>
                    import("./lib/google-drive").then(m => m.downloadAsXlsx(file.id, file.mimeType, file.resourceKey))
                );

                const workbook = new ExcelJSRuntime.Workbook();
                await workbook.xlsx.load(new Uint8Array(buffer) as any);

                let matches = parseWorkbook(workbook as any, file.name);

                logger.info("Parse tamamlandı", { fileName: file.name, matchCount: matches.length });

                // DB'ye dosya kaydını yaz/güncelle
                const driveFileDbId = await upsertDriveFile(file, folderKey, matches.length);

                if (matches.length === 0) continue;

                // SEZON KESİMİ (2026-09-30): sezon başlangıcından önceki maçlar DB'ye
                // hiç yazılmaz. Web tarafı Ayarlar'dan eski sezon verisini kalıcı
                // silebiliyor (bks-web-system → lib/matches/season-purge.ts); bu filtre
                // olmadan silinen kayıtlar bir sonraki senkronda geri geliyordu
                // (özellikle SYNC_MODE=archive-full veya güncel klasörde dosya değişince).
                // Kesim tarihi web ile ORTAK ayardan (SEASON_START_DATE) okunuyor.
                //
                // Filtre BURADA, upsert'ten önce yapılıyor — aşağıdaki buildUserAssignments
                // `matches[i]` ile `matchIds[i]`'i indeks indeks eşliyor, listeyi db-writer
                // içinde süzmek bu hizayı bozardı.
                //
                // tarihi ayrıştırılamamış satırlar (tarihDate = null) BİLEREK tutuluyor:
                // veri kaybetmek, fazladan bir satır tutmaktan daha kötü.
                const seasonCutoff = await getSeasonCutoffDate();
                const beforeCutoffCount = matches.length;
                matches = matches.filter(m => {
                    const d = parseTarihDate(m.tarih);
                    return !(d && d < seasonCutoff);
                });
                const skippedOldSeason = beforeCutoffCount - matches.length;
                if (skippedOldSeason > 0) {
                    logger.info("Sezon kesimi öncesi maçlar atlandı", {
                        fileName: file.name,
                        cutoff: seasonCutoff.toISOString().slice(0, 10),
                        skipped: skippedOldSeason,
                    });
                }
                if (matches.length === 0) continue;

                // Maçları yaz — sezon alanına folderKey'in kendisi değil, ondan çözülen
                // gerçek sezon adı ("2026-2027" gibi) yazılır (bkz. getSeasonKeyForFolder).
                const seasonKey = folderSeasonKey;
                const matchIds = await upsertParsedMatches(matches, driveFileDbId, seasonKey);
                matchesUpserted += matchIds.length;

                // Kullanıcı atamalarını oluştur
                const { assignmentCount, newAssignments } = await buildUserAssignments(matches, matchIds);
                assignmentsBuilt += assignmentCount;
                runResult.newAssignments.push(...newAssignments);

                // İptal tespiti: bu dosyadaki atamalar kontrol edilir; arşive taşıma değil,
                // hakem listesinden isim silinmesi iade sayılır. Bildirim burada GÖNDERİLMEZ —
                // tüm klasörler (current + arşiv) işlendikten sonra index.ts'deki reconcileAndNotify
                // adımında "iptal mi, güncelleme mi, başka maça atanma mı" ayrımı yapılıp öyle gönderilir.
                const scan = await detectAndMarkCancelledMatches(driveFileDbId, matches, seasonKey);
                runResult.cancellations.push(...scan.cancelled);
                runResult.shifted.push(...scan.shifted);

                // Excel'den silinen/taşınan, ataması olmayan gelecek satırlar iptal edilir
                // (aksi halde web Atamalar sayfası bunları atanacak maç sanıyor).
                await cancelRowsMissingFromFile(driveFileDbId, matches);

            } catch (err: any) {
                const errMsg = err?.message || "Bilinmeyen hata";
                logger.error("Dosya işleme hatası", { fileName: file.name, error: errMsg });
                errors.push(`${file.name}: ${errMsg}`);

                // Hatalı dosyanın kaydını parseError ile güncelle
                try {
                    await upsertDriveFile(file, folderKey, 0, errMsg);
                } catch { /* ignore secondary error */ }
            }
        }

        success = true;
        logger.info("Sync başarıyla tamamlandı", {
            folderKey, filesChecked, filesChanged, matchesUpserted, assignmentsBuilt,
            durationMs: Date.now() - startMs,
        });
        return runResult;

    } catch (err: any) {
        const errMsg = err?.message || "Bilinmeyen hata";
        logger.error("Sync kritik hata", { folderKey, error: errMsg });
        errors.push(`Kritik hata: ${errMsg}`);
        success = false;
    } finally {
        await releaseLock(folderKey, success);

        await writeSyncLog({
            syncType: getSyncMode() === "archive-full" ? "archive-full" : folderKey === "current" ? "current" : "archive",
            folderKey,
            filesChecked,
            filesChanged,
            matchesUpserted,
            assignmentsBuilt,
            durationMs: Date.now() - startMs,
            errors,
            startedAt,
        });
    }

    return runResult;
}
