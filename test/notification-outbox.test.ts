import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { resolvePending, nextRetry, RETRY_DELAYS_MIN, SAFETY_NET_DELAY_MIN } from "../src/notification-outbox";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { planWithPending, PlannedNotification } from "../src/change-notifier";
import { MatchData } from "../src/lib/match-parser";
import { NewAssignmentInfo } from "../src/user-matcher";

function md(overrides: Partial<MatchData> = {}): MatchData {
    return {
        mac_adi: "A - B", tarih: "07.09.2099", saat: "16:00", salon: "SALON",
        kategori: "U14", ligTuru: "Yerel Lig",
        hakemler: ["ALİ", "CAN"], masa_gorevlileri: [], saglikcilar: [],
        istatistikciler: [], gozlemciler: ["G1"], sahaKomiserleri: [],
        kaynak_dosya: "test", ...overrides,
    };
}
const NOW = new Date("2099-09-01T10:00:00Z");

describe("resolvePending — teyit anında karar", () => {
    const cancelRow = { kind: "CANCELLED" as const, payload: { kind: "CANCELLED", userId: 1, contentKey: "ck", match: md() } as PlannedNotification };

    test("İPTAL: kişi maça geri yazıldıysa düşer (29 Ekim yarım düzenleme senaryosu)", () => {
        const r = resolvePending(cancelRow, { userMatch: md(), userInOldMatch: false }, NOW);
        assert.equal(r.action, "drop");
    });

    test("İPTAL: kişi hâlâ yoksa gönderilir", () => {
        const r = resolvePending(cancelRow, { userMatch: null, userInOldMatch: false }, NOW);
        assert.equal(r.action, "send");
    });

    test("İPTAL: teyit anında maç başlamışsa düşer", () => {
        const r = resolvePending(cancelRow, { userMatch: null, userInOldMatch: false }, new Date("2099-09-07T14:00:00Z"));
        assert.equal(r.action, "drop");
    });

    const updatedRow = (oldMatch: MatchData) => ({
        kind: "UPDATED" as const,
        payload: { kind: "UPDATED", userId: 2, contentKey: "ck", match: md(), oldMatch, changeLines: ["eski satır"] } as PlannedNotification,
    });

    test("GÜNCELLENDİ: fark tabandan güncel satıra yeniden hesaplanır", () => {
        const r = resolvePending(updatedRow(md({ hakemler: ["X", "CAN"] })), { userMatch: md(), userInOldMatch: false }, NOW);
        assert.equal(r.action, "send");
        if (r.action === "send") assert.deepEqual(r.notification.changeLines, ["🔁 Baş Hakem: X yerine ALİ geldi"]);
    });

    test("GÜNCELLENDİ: düzenleme geri alındıysa (net fark yok) düşer", () => {
        const r = resolvePending(updatedRow(md()), { userMatch: md(), userInOldMatch: false }, NOW);
        assert.equal(r.action, "drop");
    });

    test("GÜNCELLENDİ: kişi artık maçta değilse düşer (ona ayrıca İptal gider)", () => {
        const r = resolvePending(updatedRow(md({ hakemler: ["X", "CAN"] })), { userMatch: null, userInOldMatch: false }, NOW);
        assert.equal(r.action, "drop");
    });

    const changedRow = {
        kind: "CHANGED" as const,
        payload: {
            kind: "CHANGED", userId: 3, contentKey: "new", oldContentKey: "old",
            match: md({ mac_adi: "C - D" }), oldMatch: md(),
        } as PlannedNotification,
    };

    test("DEĞİŞİKLİK: kişi yeni maçta, eski maçta değil → gönderilir", () => {
        assert.equal(resolvePending(changedRow, { userMatch: md({ mac_adi: "C - D" }), userInOldMatch: false }, NOW).action, "send");
    });

    test("DEĞİŞİKLİK: kişi eski maça geri döndüyse düşer", () => {
        assert.equal(resolvePending(changedRow, { userMatch: md({ mac_adi: "C - D" }), userInOldMatch: true }, NOW).action, "drop");
    });

    test("DEĞİŞİKLİK: yeni maçtan da çıkarıldıysa eski maç için düz İPTAL'e iner", () => {
        const r = resolvePending(changedRow, { userMatch: null, userInOldMatch: false }, NOW);
        assert.equal(r.action, "send");
        if (r.action === "send") {
            assert.equal(r.notification.kind, "CANCELLED");
            assert.equal(r.notification.contentKey, "old");
        }
    });
});

describe("planWithPending — bekleyen iptal + bu turun ataması", () => {
    const asg = (o: { userId: number; contentKey: string; match: MatchData }): NewAssignmentInfo => ({
        userId: o.userId, matchId: 1, macAdi: o.match.mac_adi, tarih: o.match.tarih, saat: o.match.saat,
        contentKey: o.contentKey, matchData: o.match,
    });

    test("29 Ekim: iptal kuyrukta bekliyor, kişi aynı maça geri yazıldı → bildirim YOK, iptal düşer", () => {
        const r = planWithPending(
            { newAssignments: [asg({ userId: 410, contentKey: "ck", match: md() })], cancellations: [], shifted: [] },
            [{ id: 77, userId: 410, contentKey: "ck", match: md() }],
            NOW,
        );
        assert.equal(r.notifications.length, 0);
        assert.deepEqual(r.consumedPendingIds, [77]);
    });

    test("bekleyen iptal + aynı gün başka maç → DEĞİŞİKLİK, iptal düşer", () => {
        const r = planWithPending(
            { newAssignments: [asg({ userId: 5, contentKey: "new", match: md({ mac_adi: "C - D", saat: "19:00" }) })], cancellations: [], shifted: [] },
            [{ id: 9, userId: 5, contentKey: "old", match: md() }],
            NOW,
        );
        assert.deepEqual(r.notifications.map(n => n.kind), ["CHANGED"]);
        assert.deepEqual(r.consumedPendingIds, [9]);
    });

    test("eşleşmeyen bekleyen iptal tekrar plana girmez, kuyrukta kalır", () => {
        const r = planWithPending(
            { newAssignments: [asg({ userId: 5, contentKey: "new", match: md({ mac_adi: "C - D", tarih: "12.09.2099" }) })], cancellations: [], shifted: [] },
            [{ id: 9, userId: 5, contentKey: "old", match: md() }],
            NOW,
        );
        assert.deepEqual(r.notifications.map(n => n.kind), ["ASSIGNED"]);
        assert.deepEqual(r.consumedPendingIds, []);
    });
});

describe("Yeniden deneme (2026-11-15)", () => {
    const now = new Date("2026-01-01T10:00:00Z");
    test("ASSIGNED tekrar: kişi maçtaysa gönderilir, değilse düşer", () => {
        const n: PlannedNotification = { kind: "ASSIGNED", userId: 1, contentKey: "k", match: md() };
        assert.equal(resolvePending({ kind: "ASSIGNED", payload: n }, { userMatch: md(), userInOldMatch: false }, now).action, "send");
        assert.equal(resolvePending({ kind: "ASSIGNED", payload: n }, { userMatch: null, userInOldMatch: false }, now).action, "drop");
    });
    test("nextRetry: dizi bitene kadar PENDING, sonra FAILED", () => {
        const r1 = nextRetry(1, now);
        assert.equal(r1.status, "PENDING");
        if (r1.status === "PENDING") assert.equal(r1.dueAt.getTime() - now.getTime(), RETRY_DELAYS_MIN[0] * 60_000);
        assert.equal(nextRetry(RETRY_DELAYS_MIN.length, now).status, "PENDING");
        assert.equal(nextRetry(RETRY_DELAYS_MIN.length + 1, now).status, "FAILED");
    });
});

// Emniyet ağı (2026-12-08): satırın vadesi koşu zaman aşımından uzun olmalı; yoksa canlı
// (henüz bitmemiş) bir turun atamaları için ikinci bir "Atama" push'u gider.
describe("Atama emniyet ağı", () => {
    test("vade sync-current.yml timeout-minutes'tan uzun", () => {
        const yml = readFileSync(join(__dirname, "..", ".github", "workflows", "sync-current.yml"), "utf8");
        const m = yml.match(/timeout-minutes:\s*(\d+)/);
        assert.ok(m, "timeout-minutes bulunamadı");
        assert.ok(SAFETY_NET_DELAY_MIN > Number(m![1]));
    });
});

// Review 2026-12-08 bulgu 1+2: emniyet satırlarının yaşam döngüsü. DB ve FCM taklit edilir
// (Prisma delegate'leri Proxy — mock.method çalışmaz, elle atayıp geri yükleriz).
describe("Atama emniyet ağı — yaşam döngüsü (DB taklitli)", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const outbox = require("../src/notification-outbox") as typeof import("../src/notification-outbox");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pushSender = require("../src/lib/push-sender") as Record<string, unknown>;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { db } = require("../src/db") as { db: any };

    function stub(t: import("node:test").TestContext, obj: any, key: string, impl: unknown) {
        const original = obj[key];
        obj[key] = impl;
        t.after(() => { obj[key] = original; });
    }

    const assignment = (userId: number, contentKey: string): NewAssignmentInfo => ({
        userId, matchId: userId * 10, macAdi: "A - B", tarih: "07.09.2099", saat: "16:00", contentKey, matchData: md(),
    });

    // Her test temiz başlar: önceki testten kalan listeyi boşalt.
    async function setup(t: import("node:test").TestContext) {
        const dropped: number[][] = [];
        let nextId = 1;
        stub(t, db.matchNotificationOutbox, "createManyAndReturn", async (args: any) =>
            args.data.map((d: any) => ({ id: nextId++, userId: d.userId, contentKey: d.contentKey })));
        stub(t, db.matchNotificationOutbox, "updateMany", async (args: any) => {
            dropped.push([...args.where.id.in]);
            return { count: args.where.id.in.length };
        });
        await outbox.disarmAssignmentSafetyNet();
        dropped.length = 0;
        return dropped;
    }

    test("normal tur: arm → disarm hepsini düşürür", async (t) => {
        const dropped = await setup(t);
        const ids = await outbox.armAssignmentSafetyNet([assignment(1, "k1"), assignment(2, "k2")]);
        assert.deepEqual(ids, [1, 2]);
        await outbox.disarmAssignmentSafetyNet();
        assert.deepEqual(dropped, [[1, 2]]);
    });

    test("başlamış maç için satır açılmaz", async (t) => {
        await setup(t);
        const ids = await outbox.armAssignmentSafetyNet([{ ...assignment(1, "k1"), tarih: "01.01.2020" }]);
        assert.deepEqual(ids, []);
    });

    test("bulgu 1: yazım yarıda kaldı → release edilen satırlar tur sonunda DÜŞMEZ", async (t) => {
        const dropped = await setup(t);
        const first = await outbox.armAssignmentSafetyNet([assignment(1, "k1")]);
        await outbox.armAssignmentSafetyNet([assignment(2, "k2")]); // başka dosya, normal
        outbox.releaseAssignmentSafetyNet(first);
        await outbox.disarmAssignmentSafetyNet();
        assert.deepEqual(dropped, [[2]]);
    });

    test("bulgu 2: gönderilen Atama'nın satırı gönderimde düşer; geçici hatalı olan tur sonuna kalır", async (t) => {
        const dropped = await setup(t);
        stub(t, pushSender, "sendMatchPush", async (userIds: number[]) =>
            ({ transientFailedUserIds: userIds[0] === 2 ? [2] : [] }));
        await outbox.armAssignmentSafetyNet([assignment(1, "k1"), assignment(2, "k2")]);
        const notes = [1, 2].map(u => ({ kind: "ASSIGNED", userId: u, contentKey: `k${u}`, match: md() }) as PlannedNotification);
        const failed = await outbox.deliverNotifications(notes);
        assert.deepEqual(failed.map(n => n.userId), [2]);
        assert.deepEqual(dropped, [[1]]);
        assert.deepEqual(outbox.getArmedSafetyRows().map(r => r.userId), [2]);
        await outbox.disarmAssignmentSafetyNet();
        assert.deepEqual(dropped, [[1], [2]]);
    });

    test("ilk kurulum (bootstrap) yolu da disarm eder", async (t) => {
        const dropped = await setup(t);
        await outbox.armAssignmentSafetyNet([assignment(1, "k1")]);
        await outbox.reconcileAndNotify([assignment(1, "k1")], [], true, []);
        assert.deepEqual(dropped, [[1]]);
    });

    test("olay yok yolu da disarm eder", async (t) => {
        const dropped = await setup(t);
        await outbox.armAssignmentSafetyNet([assignment(1, "k1")]);
        await outbox.reconcileAndNotify([], [], false, []);
        assert.deepEqual(dropped, [[1]]);
    });
});
