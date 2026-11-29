import { resolveSyncFolderKeys } from "./config";
import { runSync, RunSyncResult } from "./orchestrator";
import { runTbfMilliSync } from "./tbf-milli-sync";
import { reconcileAndNotify, flushDueNotifications } from "./notification-outbox";
import { isFirstEverSync, didWriteParsedMatchesThisRun, CancelledMatchInfo, ShiftedAssignmentInfo } from "./db-writer";
import { consolidateActiveContentKeyDuplicates } from "./lib/contentkey-consolidator";
import { isRetentionWindow, purgeOldBotRows } from "./lib/retention";
import { NewAssignmentInfo } from "./user-matcher";
import { logger } from "./logger";
import { db } from "./db";

async function main() {
    const folderKeys = await resolveSyncFolderKeys();

    logger.info("bks-bot başlıyor", {
        folderKeys,
        syncMode: process.env.SYNC_MODE ?? "normal",
        nodeVersion: process.version,
    });

    try {
        // İlk kurulum koruması: DB boşken tüm atamalar "yeni" sayılıp binlerce
        // yanlış bildirim gitmesin diye, bu run başlamadan önce TEK SEFER kontrol edilir.
        const isInitial = await isFirstEverSync();

        const allNewAssignments: NewAssignmentInfo[] = [];
        const allCancellations: CancelledMatchInfo[] = [];
        const allShifted: ShiftedAssignmentInfo[] = [];

        // Birden fazla klasör anahtarı (virgülle ayrılmış) verildiyse hepsini sırayla senkronize et —
        // federasyon "current" dışında arşiv klasörüne de güncel maç ekleyebiliyor, ikisi de otomatik taranmalı
        for (const folderKey of folderKeys) {
            const result: RunSyncResult = await runSync(folderKey);
            allNewAssignments.push(...result.newAssignments);
            allCancellations.push(...result.cancellations);
            allShifted.push(...result.shifted);
        }

        // TBF/FIBA/Milli maçları (TBL, EuroLeague, BGL, BSL, KBSL, FIBA BCL/EuroCup vb.) —
        // Drive .xlsx değil, iki canlı Google E-Tablosundan okunuyor (src/tbf-milli-sync.ts).
        // TBF_MILLI_CURRENT_SHEET_ID / TBF_MILLI_ARCHIVE_SHEET_ID ayarlı değilse sessizce atlanır.
        try {
            const tbfResult = await runTbfMilliSync();
            allNewAssignments.push(...tbfResult.newAssignments);
            allCancellations.push(...tbfResult.cancellations);
            allShifted.push(...tbfResult.shifted);
        } catch (tbfErr: any) {
            logger.error("TBF/Milli sheet sync hatası (diğer klasörler yine işlendi)", { error: tbfErr?.message });
        }

        // Tüm klasörler işlendikten SONRA tek bir uzlaştırma adımı: kullanıcı bazında
        // "güncellendi / değişti / iptal / yeni atama" ayrımı yapılıp doğru bildirim gönderilir.
        await reconcileAndNotify(allNewAssignments, allCancellations, isInitial, allShifted);

        // Teyit kuyruğu: süresi dolan İptal / Güncellendi / Değişiklik bildirimleri DB'nin
        // güncel hâliyle kontrol edilip gönderilir. Dosya değişmese bile her turda çalışır.
        if (!isInitial) {
            try {
                await flushDueNotifications();
            } catch (flushErr: any) {
                // Kuyruk hatası sync'i başarısız saymaz — kayıtlar PENDING kalır, sonraki turda denenir.
                logger.error("Bildirim teyit kuyruğu hatası", { error: flushErr?.message });
            }
        }

        // B6: Donmuş dosyalarda birikmiş aktif-aktif contentKey ikizlerini birleştir.
        // detectAndMarkCancelledMatches (db-writer.ts) yalnızca DEĞİŞEN dosyalarda çalışıyor
        // (orchestrator.ts toProcess döngüsü) — hiç değişmeyen bir dosyanın kademeli-doldurma
        // ikizleri hiç birleşmiyor. Bu adım her sync sonunda tüm DB'yi tarayıp GÜVENLİ
        // birleştirmeyi yapar (atama kullanıcıda kalır, sadece bağlı olduğu satır değişir —
        // BİLDİRİM ÜRETMEZ). Belirsiz "gerçek çıkarılma" atamalarına DOKUNMAZ. İlk kurulumda
        // atlanır (tüm veri "yeni" sayılırken çalıştırmak anlamsız).
        // Bu turda ParsedMatch'e hiç yazılmadıysa yeni ikiz oluşamaz → tarama atlanır
        // (tur ~her dakika; her turda tüm tabloyu okumak Supabase egress'ini aştı, 2026-11-13).
        // Elle tarama: scripts/consolidate-active-contentkey-duplicates.ts.
        if (!isInitial && didWriteParsedMatchesThisRun()) {
            try {
                await consolidateActiveContentKeyDuplicates();
            } catch (consErr: any) {
                // Konsolidasyon hatası sync'i başarısız saymaz — bir sonraki turda tekrar denenir.
                logger.error("contentKey konsolidasyonu hatası (sync yine de tamamlandı)", { error: consErr?.message });
            }
        }

        // Günde bir kez eski log/kuyruk satırlarını sil (src/lib/retention.ts).
        if (isRetentionWindow()) {
            try {
                await purgeOldBotRows();
            } catch (purgeErr: any) {
                logger.error("Eski satır temizliği hatası (sync yine de tamamlandı)", { error: purgeErr?.message });
            }
        }
    } catch (err: any) {
        const errMsg: string = err?.message ?? "";
        const isDbConnError =
            err?.constructor?.name === "PrismaClientInitializationError" ||
            errMsg.includes("Can't reach database server") ||
            errMsg.includes("ECONNREFUSED") ||
            errMsg.includes("connection refused") ||
            errMsg.includes("Connection timed out");

        if (isDbConnError) {
            logger.warn("Veritabanına ulaşılamadı — işlem atlandı, job başarısız sayılmıyor", { error: errMsg });
            await db.$disconnect().catch(() => {});
            process.exit(0);
        }

        logger.error("Beklenmeyen hata — işlem sonlandırılıyor", { error: errMsg });
        process.exit(1);
    } finally {
        await db.$disconnect().catch(() => {});
    }

    logger.info("bks-bot tamamlandı");
}

main();
