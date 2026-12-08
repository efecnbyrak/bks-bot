import { db } from "./db";
import { logger } from "./logger";
import { MatchData } from "./lib/match-parser";
import { diffMatch } from "./lib/squad-change";
import { isMatchStarted } from "./lib/match-time";
import {
    CancelledMatchInfo, MATCH_DATA_SELECT, ShiftedAssignmentInfo, logCancelledMatches, parsedRowToMatchData,
} from "./db-writer";
import { NewAssignmentInfo } from "./user-matcher";
import { sendMatchPush } from "./lib/push-sender";
import { NotificationKind, PendingCancel, PlannedNotification, notificationText, planWithPending } from "./change-notifier";

// Maç bildirimi TEYİT KUYRUĞU (2026-10-31).
//
// Neden var: federasyon E-Tabloyu canlı düzenlerken bot dakikada bir okuyor; bir ismin
// silinip yenisinin henüz yazılmadığı yarım hâl "iptal" sanılıyordu. 29 Ekim 20:09'da
// 15 kişiye sahte "Maç İptal" gitti, 20:17'de dosya düzelince aynı kişilere "Yeni Maça
// Atandınız" gitti (26 Ekim'den sonraki 39 iptal bildiriminin 17'si böyleydi).
//
// Kural: "Atama" anında gider (yarım düzenleme sahte atama üretmiyor — eşleşme tam isim
// istiyor). İptal / Güncellendi / Değişiklik `match_notification_outbox`'a yazılır,
// `dueAt`'e kadar bekler; süre dolunca DB'nin O ANKİ hâliyle yeniden kontrol edilir,
// hâlâ geçerliyse gönderilir (SENT), değilse sessizce düşer (DROPPED + sebep).
// DB'deki atama silme / satır iptali bugünkü gibi anında yapılır; sadece bildirim bekler.

const DRY_RUN = process.env.NOTIFY_DRY_RUN === "1";

export const CONFIRM_DELAY_MIN = Math.max(1, Number(process.env.NOTIFY_CONFIRM_DELAY_MIN) || 10);

// ASSIGNED kuyruğa sadece gönderimi geçici hatayla düşerse (yeniden deneme) yazılır.
type QueuedKind = "ASSIGNED" | "CANCELLED" | "UPDATED" | "CHANGED";

// Yeniden deneme (2026-11-15): FCM geçici hatasında (ağ, FCM 5xx, kota) bildirim
// kaybolmasın. Deneme sayısı payload'da `_attempt` olarak tutulur (şema değişmez).
// 1., 2., ... denemeden sonra bekleme (dk); dizi bitince FAILED.
export const RETRY_DELAYS_MIN = [1, 2, 5, 15, 30];

type StoredPayload = PlannedNotification & { _attempt?: number };

// Saf: başarısız gönderimden sonra satırın yeni hâli. attempt = şimdiye kadar yapılan deneme sayısı.
export function nextRetry(attempt: number, now: Date): { status: "PENDING"; dueAt: Date } | { status: "FAILED" } {
    if (attempt > RETRY_DELAYS_MIN.length) return { status: "FAILED" };
    return { status: "PENDING", dueAt: new Date(now.getTime() + RETRY_DELAYS_MIN[attempt - 1] * 60_000) };
}

// Bildirim payload'ı JSON olarak saklanır; Prisma Json alanı düz obje bekliyor.
function toPayload(n: PlannedNotification): object {
    return JSON.parse(JSON.stringify(n));
}

// Kuyruktaki iptalleri bu turun planlamasına sokmak için okur (sadece olayı olan kişiler).
export async function loadPendingCancels(userIds: number[]): Promise<PendingCancel[]> {
    if (userIds.length === 0) return [];
    const rows = await db.matchNotificationOutbox.findMany({
        where: { status: "PENDING", kind: "CANCELLED", userId: { in: userIds } },
        select: { id: true, userId: true, contentKey: true, payload: true },
    });
    return rows.map((r: { id: number; userId: number; contentKey: string | null; payload: unknown }) => ({
        id: r.id,
        userId: r.userId,
        contentKey: r.contentKey,
        match: (r.payload as unknown as PlannedNotification).match,
    }));
}

export async function dropPending(ids: number[], reason: string): Promise<void> {
    if (ids.length === 0) return;
    await db.matchNotificationOutbox.updateMany({
        where: { id: { in: ids }, status: "PENDING" },
        data: { status: "DROPPED", dropReason: reason, sentAt: new Date() },
    });
}

// İptal / Güncellendi / Değişiklik bildirimlerini kuyruğa yazar. Aynı kişi + maç +
// tür için zaten bekleyen bir kayıt varsa yenisi açılmaz: ilk kaydın tabanı (eski
// kadro/tarih) korunur, art arda yapılan düzenlemeler teyitte tek bir net farka iner.
export async function enqueueNotifications(notifications: PlannedNotification[], now: Date = new Date()): Promise<number> {
    const queued = notifications.filter(n => n.kind !== "ASSIGNED");
    if (queued.length === 0) return 0;

    const existing = await db.matchNotificationOutbox.findMany({
        where: { status: "PENDING", userId: { in: [...new Set(queued.map(n => n.userId))] } },
        select: { userId: true, kind: true, contentKey: true },
    });
    const has = new Set(existing.map((e: { userId: number; kind: string; contentKey: string | null }) =>
        `${e.userId}|${e.kind}|${e.contentKey ?? ""}`));

    const dueAt = new Date(now.getTime() + CONFIRM_DELAY_MIN * 60_000);
    const data = queued
        .filter(n => !has.has(`${n.userId}|${n.kind}|${n.contentKey ?? ""}`))
        .map(n => ({
            userId: n.userId,
            kind: n.kind,
            contentKey: n.contentKey,
            oldContentKey: n.oldContentKey ?? null,
            payload: toPayload(n),
            dueAt,
        }));
    if (data.length > 0) await db.matchNotificationOutbox.createMany({ data });
    return data.length;
}

// --- Atama emniyet ağı (2026-12-08) ---
//
// Neden var: GitHub Actions koşusu 10 dk zaman aşımında ÖLDÜRÜLÜNCE (büyük dosya turu)
// atamalar DB'ye yazılmış ama reconcileAndNotify'a hiç gelinmemiş oluyordu. Sonraki tur
// bu atamaları "zaten var" saydığı için "Maç Atamanız Geldi" bir daha HİÇ üretilmiyordu
// (26 Kas – 7 Ara arası 11 öldürülen koşu; kişi maçı Maçlarım'da görüp push almadı).
// Çözüm: atamalar yazılmadan ÖNCE her yeni atama için ASSIGNED kuyruk satırı açılır,
// vadesi koşu zaman aşımından uzun. Tur normal biterse reconcileAndNotify bunları düşürür
// (asıl plan — Atama / Değişiklik / Güncellendi — uygulanmıştır). Süreç ölürse satırlar
// kalır, sonraki turun flushDueNotifications'ı resolvePending ASSIGNED kuralıyla gönderir
// (kişi hâlâ maçta + maç başlamadıysa). Bedeli: ölen turda Değişiklik/Güncellendi olacak
// durum "Atama" olarak gider — sessiz kayıptan iyidir. Şema değişmez.
export const SAFETY_NET_DELAY_MIN = 15; // sync-current.yml timeout-minutes (10) + pay

// Bu turda açılan emniyet satırları (kişi + maç anahtarıyla — gönderim anında tek tek düşürülebilsin).
export interface ArmedSafetyRow { id: number; userId: number; contentKey: string | null }
let armedSafety: ArmedSafetyRow[] = [];

// Test için: bu turun bekleyen emniyet satırları (kopya).
export function getArmedSafetyRows(): ArmedSafetyRow[] {
    return [...armedSafety];
}

// Yeni atamalar için emniyet satırlarını açar. Başlamış maçlar atlanır. Açılan id'leri döner
// (atama yazımı yarıda kalırsa çağıran bunları `releaseAssignmentSafetyNet` ile bırakır).
export async function armAssignmentSafetyNet(items: NewAssignmentInfo[], now: Date = new Date()): Promise<number[]> {
    if (DRY_RUN) return [];
    const future = items.filter(a => !isMatchStarted(a.tarih, a.saat, now));
    if (future.length === 0) return [];
    const dueAt = new Date(now.getTime() + SAFETY_NET_DELAY_MIN * 60_000);
    const rows = await db.matchNotificationOutbox.createManyAndReturn({
        data: future.map(a => ({
            userId: a.userId,
            kind: "ASSIGNED",
            contentKey: a.contentKey,
            oldContentKey: null,
            payload: toPayload({ kind: "ASSIGNED", userId: a.userId, contentKey: a.contentKey, match: a.matchData }),
            dueAt,
        })),
        select: { id: true, userId: true, contentKey: true },
    });
    const armed = rows as ArmedSafetyRow[];
    armedSafety.push(...armed);
    return armed.map(r => r.id);
}

// Atama yazımı yarıda hata alınca: bu satırlar tur sonunda DÜŞÜRÜLMESİN diye listeden çıkarılır,
// DB'de PENDING kalır. Yazılmış atamaya 15 dk sonra Atama gider; yazılmamış atamayı
// resolvePending ("kişi hâlâ maçta mı") zaten düşürür. Aksi halde sonraki tur atamayı
// "zaten var" sayar ve push hiç gitmez (review 2026-12-08, bulgu 1).
export function releaseAssignmentSafetyNet(ids: number[]): void {
    if (ids.length === 0) return;
    const drop = new Set(ids);
    armedSafety = armedSafety.filter(r => !drop.has(r.id));
}

// Anında gönderilen Atama'ların emniyet satırları hemen düşürülür: koşu gönderimin ortasında
// öldürülürse push almış kişiye 15 dk sonra ikinci "Atama" gitmesin (review 2026-12-08, bulgu 2).
async function disarmDelivered(sent: PlannedNotification[]): Promise<void> {
    if (armedSafety.length === 0 || sent.length === 0) return;
    const keys = new Set(sent.map(n => `${n.userId}|${n.contentKey ?? ""}`));
    const ids: number[] = [];
    armedSafety = armedSafety.filter(r => {
        if (!keys.has(`${r.userId}|${r.contentKey ?? ""}`)) return true;
        ids.push(r.id);
        return false;
    });
    await dropPending(ids, "Emniyet ağı: Atama gönderildi");
}

// Tur normal bittiğinde kalan emniyet satırlarını düşürür (plan zaten uygulandı).
export async function disarmAssignmentSafetyNet(): Promise<void> {
    const ids = armedSafety.map(r => r.id);
    armedSafety = [];
    await dropPending(ids, "Emniyet ağı: tur normal bitti");
}

// --- Teyit kararı (saf, DB'siz, testli) ---

export interface PendingRow {
    kind: QueuedKind;
    payload: PlannedNotification;
}

// Teyit anında DB'den okunan güncel durum.
export interface CurrentState {
    // Kişinin bildirimdeki maçın (contentKey) aktif bir satırında ataması var mı; varsa o satırın hâli.
    userMatch: MatchData | null;
    // CHANGED için: kişi ESKİ maçta (oldContentKey) hâlâ duruyor mu.
    userInOldMatch: boolean;
}

export type Resolution =
    | { action: "send"; notification: PlannedNotification }
    | { action: "drop"; reason: string };

export function resolvePending(row: PendingRow, state: CurrentState, now: Date = new Date()): Resolution {
    const n = row.payload;

    // Atama yeniden denemesi: kişi hâlâ maçtaysa ve maç başlamadıysa güncel hâliyle gönder.
    if (row.kind === "ASSIGNED") {
        if (!state.userMatch) return { action: "drop", reason: "Kişi artık maçta değil" };
        if (isMatchStarted(state.userMatch.tarih, state.userMatch.saat, now)) return { action: "drop", reason: "Maç başladı" };
        return { action: "send", notification: { ...n, match: state.userMatch } };
    }

    if (row.kind === "CANCELLED") {
        if (state.userMatch) return { action: "drop", reason: "Kişi maça geri yazıldı" };
        if (isMatchStarted(n.match.tarih, n.match.saat, now)) return { action: "drop", reason: "Maç başladı" };
        return { action: "send", notification: n };
    }

    if (row.kind === "UPDATED") {
        if (!state.userMatch) return { action: "drop", reason: "Kişi artık maçta değil" };
        if (isMatchStarted(state.userMatch.tarih, state.userMatch.saat, now)) return { action: "drop", reason: "Maç başladı" };
        // Fark tabandan (ilk kayıttaki eski hâl) güncel satıra yeniden hesaplanır —
        // arada geri alınan düzenlemeler bildirime girmez.
        const changeLines = diffMatch(n.oldMatch ?? null, state.userMatch);
        if (changeLines.length === 0) return { action: "drop", reason: "Net değişiklik kalmadı" };
        return { action: "send", notification: { ...n, match: state.userMatch, changeLines } };
    }

    // CHANGED
    if (state.userMatch) {
        if (isMatchStarted(state.userMatch.tarih, state.userMatch.saat, now)) return { action: "drop", reason: "Maç başladı" };
        if (state.userInOldMatch) return { action: "drop", reason: "Kişi eski maçta da duruyor" };
        return { action: "send", notification: { ...n, match: state.userMatch } };
    }
    // Yeni maçta değil: eski maçtan çıkarılma hâlâ geçerliyse düz iptal olarak gönder.
    if (!state.userInOldMatch && n.oldMatch && !isMatchStarted(n.oldMatch.tarih, n.oldMatch.saat, now)) {
        return {
            action: "send",
            notification: { kind: "CANCELLED", userId: n.userId, contentKey: n.oldContentKey ?? null, match: n.oldMatch },
        };
    }
    return { action: "drop", reason: "Kişi yeni maçta değil" };
}

// Kişinin verilen contentKey'e ait aktif bir satırda ataması varsa o satırın MatchData'sı.
async function findUserMatch(userId: number, contentKey: string | null): Promise<MatchData | null> {
    if (!contentKey) return null;
    const row = await db.parsedMatch.findFirst({
        where: { contentKey, cancelledAt: null, userAssignments: { some: { userId } } },
        orderBy: { id: "desc" },
        select: MATCH_DATA_SELECT,
    });
    return row ? parsedRowToMatchData(row) : null;
}

// Süresi dolan kayıtları teyit edip gönderir. Her bot turunun sonunda çağrılır
// (dosya değişmese bile) — böylece bekleyen bildirim en geç süre + ~1 dk içinde gider.
export async function flushDueNotifications(now: Date = new Date()): Promise<void> {
    if (DRY_RUN) return; // kuru çalıştırmada kuyruğa dokunulmaz
    const due = await db.matchNotificationOutbox.findMany({
        where: { status: "PENDING", dueAt: { lte: now } },
        orderBy: { id: "asc" },
        take: 500,
        select: { id: true, userId: true, kind: true, contentKey: true, oldContentKey: true, payload: true },
    });
    if (due.length === 0) return;

    const toSend: PlannedNotification[] = [];
    const sentIds: number[] = [];
    // Gönderilen bildirim → outbox satırı (yeniden deneme için).
    const rowOf = new Map<PlannedNotification, { id: number; attempt: number; payload: StoredPayload }>();
    const drops = new Map<string, number[]>();

    for (const r of due) {
        try {
            const payload = r.payload as unknown as StoredPayload;
            const userMatch = await findUserMatch(r.userId, r.contentKey);
            const userInOldMatch = r.kind === "CHANGED" ? !!(await findUserMatch(r.userId, r.oldContentKey)) : false;
            const res = resolvePending({ kind: r.kind as QueuedKind, payload }, { userMatch, userInOldMatch }, now);
            if (res.action === "send") {
                toSend.push(res.notification);
                sentIds.push(r.id);
                rowOf.set(res.notification, { id: r.id, attempt: (payload._attempt ?? 0) + 1, payload });
            } else {
                const list = drops.get(res.reason) ?? [];
                list.push(r.id);
                drops.set(res.reason, list);
            }
        } catch (err: any) {
            // Tek kaydın hatası diğerlerini durdurmaz; kayıt PENDING kalır, sonraki turda tekrar denenir.
            logger.error("Bildirim teyidi başarısız", { outboxId: r.id, error: err?.message });
        }
    }

    // Önce SENT işaretlenir, sonra gönderilir: süreç gönderim ortasında ölürse aynı bildirim
    // bir sonraki turda İKİNCİ kez gitmesin. FCM'in geçici hata DÖNDÜĞÜ kişiler ise aşağıda
    // tekrar PENDING'e alınır (2026-11-15) — sessiz kayıp yok.
    if (sentIds.length > 0) {
        await db.matchNotificationOutbox.updateMany({
            where: { id: { in: sentIds } },
            data: { status: "SENT", sentAt: new Date() },
        });
    }
    for (const [reason, ids] of drops) await dropPending(ids, reason);

    const failed = toSend.length > 0 ? await deliverNotifications(toSend, n => rowOf.get(n)?.attempt ?? 1) : [];
    let retried = 0;
    let gaveUp = 0;
    for (const n of failed) {
        const row = rowOf.get(n);
        if (!row) continue;
        const next = nextRetry(row.attempt, new Date());
        if (next.status === "FAILED") {
            gaveUp++;
            await db.matchNotificationOutbox.update({
                where: { id: row.id },
                data: { status: "FAILED", dropReason: `FCM ${row.attempt} denemede ulaştıramadı` },
            });
        } else {
            retried++;
            await db.matchNotificationOutbox.update({
                where: { id: row.id },
                data: { status: "PENDING", dueAt: next.dueAt, sentAt: null, payload: toPayload({ ...row.payload, _attempt: row.attempt } as PlannedNotification) },
            });
        }
    }

    // Yeniden denemeler tükenince (FAILED) e-posta GÖNDERİLMEZ (kullanıcı kararı 2026-11-16:
    // maç bildirimi sadece push). İz: outbox FAILED satırı + push_deliveries TRANSIENT_FAIL.

    const count = (k: string) => toSend.filter(n => n.kind === k).length;
    logger.info("Teyit kuyruğu işlendi", {
        gonderilen: toSend.length,
        iptal: count("CANCELLED"),
        guncellendi: count("UPDATED"),
        degisti: count("CHANGED"),
        atamaTekrar: count("ASSIGNED"),
        yenidenDenenecek: retried,
        vazgecildi: gaveUp,
        dusen: Object.fromEntries([...drops].map(([k, v]) => [k, v.length])),
    });
}

// Bildirimleri gönderir. CANCELLED (tek başına "Maç Atamanız İptal Edildi") kişiye
// GÖNDERİLMEZ — ne push ne "Maç İadesi" duyurusu (kullanıcı kararı 2026-11-30). Sadece
// Loglar'a iz düşer. Kuyruk/planlama bilinçli olarak aynı kalır: outbox satırı SENT olur ki
// user-matcher geri yazılan kişiye yeniden "Atandınız" göndersin, ve iptal aynı kişinin
// yeni atamasıyla eşleşince "Güncellendi"/"Değişiklik Var" üretmeye devam etsin.
// Dönüş: FCM geçici hatasıyla HİÇBİR cihazına ulaşılamayan bildirimler (çağıran yeniden dener).
// Her kişinin sonucu push-sender'da push_deliveries'e yazılır (teslim kaydı, 2026-11-16).
// Maç bildirimi e-postayla GÖNDERİLMEZ (kullanıcı kararı 2026-11-16). attemptOf: yeniden
// denemede kaçıncı deneme olduğu (teslim kaydına yazılır), verilmezse 1.
export async function deliverNotifications(
    notifications: PlannedNotification[],
    attemptOf: (n: PlannedNotification) => number = () => 1
): Promise<PlannedNotification[]> {
    const failed: PlannedNotification[] = [];
    const cancelGroups = new Map<string, { n: PlannedNotification; userIds: number[] }>();
    for (const n of notifications) {
        if (n.kind !== "CANCELLED") continue;
        const key = n.contentKey ?? `${n.match.mac_adi}|${n.match.tarih}`;
        const g = cancelGroups.get(key) ?? { n, userIds: [] };
        g.userIds.push(n.userId);
        cancelGroups.set(key, g);
    }

    if (cancelGroups.size > 0) {
        try {
            await logCancelledMatches(
                [...cancelGroups.values()].map(g => ({
                    matchId: 0, matchKey: "", contentKey: g.n.contentKey,
                    macAdi: g.n.match.mac_adi, tarih: g.n.match.tarih, affectedUserIds: g.userIds,
                }))
            );
        } catch (err: any) {
            logger.error("İptal log kaydı yazılamadı", { error: err?.message });
        }
        logger.info("İptal bildirimi gönderilmedi (kapalı)", { mac: cancelGroups.size });
    }

    // 5'erli paralel gönderim (2026-12-08): sırayla gönderimde kişi başına ~1,5 sn sürüyordu
    // (ABD runner ↔ Frankfurt DB); 288 atamalık turda ~7 dk → 10 dk zaman aşımı. 5 = DB
    // havuz limiti (user-matcher ASSIGN_BATCH ile aynı). Her bildirim yine ayrı ve kendi
    // hatasıyla ele alınır; sonuç/teslim kaydı mantığı değişmedi.
    const toDeliver = notifications.filter(n => n.kind !== "CANCELLED");
    const SEND_BATCH = 5;
    for (let i = 0; i < toDeliver.length; i += SEND_BATCH) {
        const sentAssigned: PlannedNotification[] = [];
        await Promise.all(toDeliver.slice(i, i + SEND_BATCH).map(async n => {
            try {
                const extra = n.kind === "CHANGED"
                    ? { oldMatchName: n.oldMatch?.mac_adi ?? "", newMatchName: n.match.mac_adi }
                    : undefined;
                const res = await sendMatchPush([n.userId], n.kind, notificationText(n), extra, {
                    refKey: n.contentKey,
                    attempt: attemptOf(n),
                });
                if (res.transientFailedUserIds.length > 0) failed.push(n);
                else if (n.kind === "ASSIGNED") sentAssigned.push(n);
            } catch (err: any) {
                logger.error("Bildirim gönderilemedi", { kind: n.kind, userId: n.userId, error: err?.message });
                failed.push(n);
            }
        }));
        // Emniyet satırı düşürme hatası gönderimi durdurmaz: satır kalır, tur sonunda disarm düşürür.
        try {
            await disarmDelivered(sentAssigned);
        } catch (err: any) {
            logger.error("Emniyet satırı düşürülemedi", { error: err?.message });
        }
    }
    return failed;
}

// Bir sync turunun olaylarını planlar: Atama anında gönderilir, gerisi teyit kuyruğuna
// yazılır. Bekleyen iptaller bu turun yeni atamalarıyla eşleşirse düşer / dönüşür.
export async function reconcileAndNotify(
    newAssignments: NewAssignmentInfo[],
    cancellations: CancelledMatchInfo[],
    isInitialBootstrap: boolean,
    shifted: ShiftedAssignmentInfo[] = []
): Promise<void> {
    if (isInitialBootstrap) {
        logger.info("İlk kurulum — bildirim gönderimi atlandı", {
            newAssignmentCount: newAssignments.length,
            cancellationCount: cancellations.reduce((sum, c) => sum + c.affectedUserIds.length, 0),
            shiftedCount: shifted.length,
        });
        await disarmAssignmentSafetyNet();
        return;
    }

    if (newAssignments.length === 0 && cancellations.length === 0 && shifted.length === 0) {
        await disarmAssignmentSafetyNet();
        return;
    }

    // Bekleyen iptaller sadece bu turda yeni ataması olan kişiler için anlamlı.
    const pending = await loadPendingCancels([...new Set(newAssignments.map(a => a.userId))]);
    const { notifications, consumedPendingIds } = planWithPending({ newAssignments, cancellations, shifted }, pending);

    if (DRY_RUN) {
        logger.info("NOTIFY_DRY_RUN — bildirimler GÖNDERİLMEDİ, kuyruğa YAZILMADI", {
            planlanan: notifications.map(n => ({ kind: n.kind, userId: n.userId })),
            dusecekBekleyenIptal: consumedPendingIds.length,
        });
        return;
    }

    await dropPending(consumedPendingIds, "Aynı turda yeniden atandı (birleşti / geri geldi)");
    const queuedCount = await enqueueNotifications(notifications);
    const immediate = notifications.filter(n => n.kind === "ASSIGNED");
    const failedImmediate = immediate.length > 0 ? await deliverNotifications(immediate) : [];
    // Plan uygulandı (Atama gönderildi, diğerleri kuyrukta) → emniyet satırları gereksiz.
    await disarmAssignmentSafetyNet();
    if (failedImmediate.length > 0) {
        // Atama anında gider; FCM geçici hata verdiyse kaybolmasın — kuyruktan yeniden denenir
        // (gönderim anında kişinin hâlâ maçta olduğu yeniden kontrol edilir).
        const first = nextRetry(1, new Date());
        const dueAt = first.status === "PENDING" ? first.dueAt : new Date();
        await db.matchNotificationOutbox.createMany({
            data: failedImmediate.map(n => ({
                userId: n.userId,
                kind: "ASSIGNED",
                contentKey: n.contentKey,
                oldContentKey: null,
                payload: toPayload({ ...n, _attempt: 1 } as PlannedNotification),
                dueAt,
            })),
        });
    }

    const count = (k: NotificationKind) => notifications.filter(n => n.kind === k).length;
    logger.info("Bildirimler planlandı", {
        yeniAtamaGonderildi: immediate.length - failedImmediate.length,
        yeniAtamaTekrarKuyrugu: failedImmediate.length,
        kuyrugaYazildi: queuedCount,
        iptal: count("CANCELLED"),
        guncellendi: count("UPDATED"),
        degisti: count("CHANGED"),
        dusenBekleyenIptal: consumedPendingIds.length,
    });
}
