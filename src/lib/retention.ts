import { db } from "../db";
import { logger } from "../logger";

// Eski log/kuyruk satırlarını siler (2026-11-29, Supabase egress). Bu iki tabloya temizlik
// yoktu: worker_sync_logs dakikada 1 satır büyüyordu (73 bin satır), outbox 8 MB — ikisi de
// her gece VPS'teki pg_dump'la Supabase'den tekrar tekrar indiriliyordu.
// SENT + CANCELLED outbox satırları SİLİNMEZ: user-matcher "iptal bildirimi gitmiş kişi
// geri yazılınca yeniden Atandınız" kararını bunlardan verir.
export const SYNC_LOG_KEEP_DAYS = 14;
export const OUTBOX_KEEP_DAYS = 30;

// Tur ~3 dakikada bir çalışıyor (cron-job.org tetiği, saatte ~20 tur); temizlik günde bir kez (UTC 01:00–01:02 arası turlarda) yapılır.
export function isRetentionWindow(now: Date = new Date()): boolean {
    return now.getUTCHours() === 1 && now.getUTCMinutes() < 3;
}

export async function purgeOldBotRows(now: Date = new Date()): Promise<void> {
    const day = 24 * 60 * 60 * 1000;
    const logs = await db.workerSyncLog.deleteMany({
        where: { startedAt: { lt: new Date(now.getTime() - SYNC_LOG_KEEP_DAYS * day) } },
    });
    const outbox = await db.matchNotificationOutbox.deleteMany({
        where: {
            createdAt: { lt: new Date(now.getTime() - OUTBOX_KEEP_DAYS * day) },
            status: { not: "PENDING" },
            NOT: { status: "SENT", kind: "CANCELLED" },
        },
    });
    logger.info("Eski bot satırları temizlendi", { syncLogs: logs.count, outbox: outbox.count });
}
