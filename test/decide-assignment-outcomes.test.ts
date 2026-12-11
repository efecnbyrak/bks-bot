import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { decideAssignmentOutcomes, AssignmentDecisionInput } from "../src/db-writer";
import { MatchData } from "../src/lib/match-parser";

function md(overrides: Partial<MatchData> = {}): MatchData {
    return {
        mac_adi: "A - B", tarih: "07.09.2099", saat: "16:00", salon: "SALON",
        kategori: "U14", ligTuru: "Yerel Lig",
        hakemler: [], masa_gorevlileri: [], saglikcilar: [],
        istatistikciler: [], gozlemciler: [], sahaKomiserleri: [],
        kaynak_dosya: "test", ...overrides,
    };
}

// Kısayol: verilen contentKey'ler işlenen dosyada varsayılır (aksi belirtilmedikçe)
function input(
    assignments: AssignmentDecisionInput["assignments"],
    activeRowsByContentKey: AssignmentDecisionInput["activeRowsByContentKey"],
    opts: Partial<Pick<AssignmentDecisionInput, "currentFileContentKeys" | "movedContentKeys">> = {}
): AssignmentDecisionInput {
    return {
        assignments,
        activeRowsByContentKey,
        currentFileContentKeys: opts.currentFileContentKeys ?? new Set([...activeRowsByContentKey.keys()]),
        movedContentKeys: opts.movedContentKeys ?? new Set(),
    };
}

describe("decideAssignmentOutcomes", () => {
    test("kullanıcı hâlâ atandığı satırın kadrosunda → KEPT", () => {
        const out = decideAssignmentOutcomes(input(
            [{ userId: 1, nameInSpreadsheet: "AHMET YILMAZ",
               match: { id: 100, contentKey: "ck1", macAdi: "A - B", tarih: "07.09.2099" } }],
            new Map([["ck1", [{ id: 100, data: md({ hakemler: ["AHMET YILMAZ"] }) }]]]),
        ));
        assert.equal(out[0].kind, "KEPT");
    });

    test("kullanıcının ismi maçın HİÇBİR satırında yok → CANCELLED", () => {
        const out = decideAssignmentOutcomes(input(
            [{ userId: 1, nameInSpreadsheet: "AHMET YILMAZ",
               match: { id: 100, contentKey: "ck1", macAdi: "A - B", tarih: "07.09.2099" } }],
            new Map([["ck1", [{ id: 100, data: md({ hakemler: ["BAŞKA KİŞİ"] }) }]]]),
        ));
        assert.equal(out[0].kind, "CANCELLED");
    });

    test("maç işlenen dosyada yok + moved listesinde → MOVED (arşive taşınma, sessiz)", () => {
        const out = decideAssignmentOutcomes(input(
            [{ userId: 1, nameInSpreadsheet: "AHMET YILMAZ",
               match: { id: 100, contentKey: "ck1", macAdi: "A - B", tarih: "07.09.2099" } }],
            new Map(),
            { currentFileContentKeys: new Set(), movedContentKeys: new Set(["ck1"]) },
        ));
        assert.equal(out[0].kind, "MOVED");
    });

    test("maç işlenen dosyada yok + moved DEĞİL + GELECEK tarihli → CANCELLED", () => {
        const out = decideAssignmentOutcomes(input(
            [{ userId: 1, nameInSpreadsheet: "AHMET YILMAZ",
               match: { id: 100, contentKey: "ck1", macAdi: "A - B", tarih: "07.09.2099" } }],
            new Map(),
            { currentFileContentKeys: new Set(), movedContentKeys: new Set() },
        ));
        assert.equal(out[0].kind, "CANCELLED");
    });

    test("maç işlenen dosyada yok + moved DEĞİL + GEÇMİŞ tarihli → EXPIRED_WINDOW (kayan pencere dosyası, dokunma)", () => {
        const out = decideAssignmentOutcomes(input(
            [{ userId: 1, nameInSpreadsheet: "AHMET YILMAZ",
               match: { id: 100, contentKey: "ck1", macAdi: "A - B", tarih: "07.09.2020" } }],
            new Map(),
            { currentFileContentKeys: new Set(), movedContentKeys: new Set() },
        ));
        assert.equal(out[0].kind, "EXPIRED_WINDOW");
    });

    test("kademeli doldurma: kullanıcı eski satırda, kanonik (dolu) satır aynı dosyada → ROW_SHIFTED", () => {
        const out = decideAssignmentOutcomes(input(
            [{ userId: 1, nameInSpreadsheet: "AHMET YILMAZ",
               match: { id: 100, contentKey: "ck1", macAdi: "A - B", tarih: "07.09.2099" } }],
            new Map([["ck1", [
                { id: 100, data: md({ masa_gorevlileri: ["AHMET YILMAZ"] }) },
                { id: 200, data: md({ hakemler: ["X", "Y"], masa_gorevlileri: ["AHMET YILMAZ", "Z"] }) },
            ]]]),
        ));
        assert.equal(out[0].kind, "ROW_SHIFTED");
        assert.equal(out[0].toMatchId, 200);
    });

    test("isim sırası ters (fuzzy nameMatches) — profil adı verilirse KEPT sayılır", () => {
        const out = decideAssignmentOutcomes(input(
            [{ userId: 1, nameInSpreadsheet: "EFE CAN BAYRAK", firstName: "EFE CAN", lastName: "BAYRAK",
               match: { id: 100, contentKey: "ck1", macAdi: "A - B", tarih: "07.09.2099" } }],
            new Map([["ck1", [{ id: 100, data: md({ hakemler: ["BAYRAK EFE CAN"] }) }]]]),
        ));
        assert.equal(out[0].kind, "KEPT");
    });

    test("contentKey null (geçiş dönemi kaydı) → KEPT (dokunma)", () => {
        const out = decideAssignmentOutcomes(input(
            [{ userId: 1, nameInSpreadsheet: "AHMET YILMAZ",
               match: { id: 100, contentKey: null, macAdi: "A - B", tarih: "07.09.2099" } }],
            new Map(),
        ));
        assert.equal(out[0].kind, "KEPT");
    });

    // ---- KANITLANMIŞ ÜRETİM VAKASI (2026-09-06, 08:02) ----
    // 227821: hakemler=[HASAN HÜSEYİN DEVECİ, EMRE EFE CİHAN], masa=[BAŞAK ÇELİK, ESER FIRIL, BİROL ÖZDAL], saglik=[MERVE KAYA]
    // 228013 AKTİF aynı contentKey: hakemler AYNI, masa=[BAŞAK ÇELİK, ESER FIRIL, EVİN ÖZDEMİR], saglik=[MERVE KAYA], +gozlemci +sahaKomiseri
    // Beklenen: 5 kişi maçta kaldı, sadece BİROL ÖZDAL çıkarıldı
    test("gerçek vaka 227821/228013 — iptal ÖNCESİ tur: 5 kişi CANCELLED OLMAMALI", () => {
        const row227821 = md({
            hakemler: ["HASAN HÜSEYİN DEVECİ", "EMRE EFE CİHAN"],
            masa_gorevlileri: ["BAŞAK ÇELİK", "ESER FIRIL", "BİROL ÖZDAL"],
            saglikcilar: ["MERVE KAYA"],
        });
        const row228013 = md({
            hakemler: ["HASAN HÜSEYİN DEVECİ", "EMRE EFE CİHAN"],
            masa_gorevlileri: ["BAŞAK ÇELİK", "ESER FIRIL", "EVİN ÖZDEMİR"],
            saglikcilar: ["MERVE KAYA"],
            gozlemciler: ["SAVAŞ ERTÜRK"], sahaKomiserleri: ["AZMİ HAKAN ARK"],
        });
        const people = [
            { userId: 216, name: "BAŞAK ÇELİK" }, { userId: 291, name: "ESER FIRIL" },
            { userId: 492, name: "MERVE KAYA" }, { userId: 524, name: "EMRE EFE CİHAN" },
            { userId: 552, name: "HASAN HÜSEYİN DEVECİ" }, { userId: 222, name: "BİROL ÖZDAL" },
        ];
        const out = decideAssignmentOutcomes(input(
            people.map(p => ({
                userId: p.userId, nameInSpreadsheet: p.name,
                match: { id: 227821, contentKey: "ck-akademi", macAdi: "AKADEMİ", tarih: "07.09.2099" },
            })),
            new Map([["ck-akademi", [
                { id: 227821, data: row227821 },
                { id: 228013, data: row228013 },
            ]]]),
        ));
        const byUser = new Map(out.map(o => [o.userId, o.kind]));
        for (const uid of [216, 291, 492, 524, 552]) {
            assert.notEqual(byUser.get(uid), "CANCELLED", `user ${uid} CANCELLED olmamalı`);
        }
    });

    test("gerçek vaka — iptal SONRASI tur: sadece 228013 aktif → 5 kişi ROW_SHIFTED, BİROL ÖZDAL CANCELLED", () => {
        const row228013 = md({
            hakemler: ["HASAN HÜSEYİN DEVECİ", "EMRE EFE CİHAN"],
            masa_gorevlileri: ["BAŞAK ÇELİK", "ESER FIRIL", "EVİN ÖZDEMİR"],
            saglikcilar: ["MERVE KAYA"],
        });
        const people = [
            { userId: 216, name: "BAŞAK ÇELİK" }, { userId: 291, name: "ESER FIRIL" },
            { userId: 492, name: "MERVE KAYA" }, { userId: 524, name: "EMRE EFE CİHAN" },
            { userId: 552, name: "HASAN HÜSEYİN DEVECİ" }, { userId: 222, name: "BİROL ÖZDAL" },
        ];
        const out = decideAssignmentOutcomes(input(
            people.map(p => ({
                userId: p.userId, nameInSpreadsheet: p.name,
                match: { id: 227821, contentKey: "ck-akademi", macAdi: "AKADEMİ", tarih: "07.09.2099" },
            })),
            new Map([["ck-akademi", [{ id: 228013, data: row228013 }]]]),
        ));
        const byUser = new Map(out.map(o => [o.userId, o]));
        for (const uid of [216, 291, 492, 524, 552]) {
            assert.equal(byUser.get(uid)!.kind, "ROW_SHIFTED", `user ${uid} ROW_SHIFTED olmalı`);
            assert.equal(byUser.get(uid)!.toMatchId, 228013);
        }
        assert.equal(byUser.get(222)!.kind, "CANCELLED");
    });

    test("kademeli doldurma — dosya revizyonu (1.HAFTA → 1.HAFTA_R1): eski dosyadaki atama yeni dosyadaki kanonik satıra ROW_SHIFTED", () => {
        // Eski dosya (896): masa=[ZEHRA AKAN] — bu dosya artık işlenmiyor, contentKey current'te yok
        // Yeni dosya (901): tam kadro — currentFileContentKeys'te var
        const out = decideAssignmentOutcomes(input(
            [{ userId: 1, nameInSpreadsheet: "ZEHRA AKAN",
               match: { id: 221614, contentKey: "ckHafta", macAdi: "ÜMRANİYE - İGSK", tarih: "28.08.2099" } }],
            new Map([["ckHafta", [
                { id: 221614, data: md({ masa_gorevlileri: ["ZEHRA AKAN"] }) },
                { id: 222649, data: md({ hakemler: ["A", "B"], masa_gorevlileri: ["ZEHRA AKAN", "C", "D"] }) },
            ]]]),
        ));
        assert.equal(out[0].kind, "ROW_SHIFTED");
        assert.equal(out[0].toMatchId, 222649);
    });

    // ---- KANITLANMIŞ ÜRETİM VAKASI (destek talebi, 2026-09-24) ----
    // matchId 231266 (eski, 3.HAFTA dosyası): hakemler=[ALİ CAN YILMAZ, EMİR EREN],
    //   masa=[ALPKAN HACIYAKUPOĞLU, ALTAN CANDAN, BERFİN DAĞ]
    // matchId 231822 AKTİF aynı contentKey (kademeli kadro dolmuş, daha geniş):
    //   hakemler=[AYHAN CEM AKAN, EMİR EREN] (ALİ CAN YILMAZ çıkarılmış),
    //   masa AYNI + saglik/istatistik/gozlemci/sahaKomiseri de dolmuş.
    // Beklenen: EMİR EREN/ALPKAN/ALTAN/BERFİN ROW_SHIFTED, ALİ CAN YILMAZ CANCELLED.
    // Bu, `detectAndMarkCancelledMatches`'teki eksik silme adımının (CANCELLED kararı
    // verilen UserMatchAssignment satırının hiç silinmemesi) canlıda yakalandığı vaka —
    // saf karar fonksiyonu burada zaten doğruydu, hata UYGULAMA adımındaydı (bkz. fix).
    test("gerçek vaka Ali Can Yılmaz (231266→231822) — çıkarılan kişi CANCELLED, kalanlar ROW_SHIFTED", () => {
        const rowEski = md({
            mac_adi: "DARÜŞŞAFAKA - İSTANBUL VARDAR (A)", tarih: "19.09.2099",
            hakemler: ["ALİ CAN YILMAZ", "EMİR EREN"],
            masa_gorevlileri: ["ALPKAN HACIYAKUPOĞLU", "ALTAN CANDAN", "BERFİN DAĞ"],
        });
        const rowYeni = md({
            mac_adi: "DARÜŞŞAFAKA - İSTANBUL VARDAR (A)", tarih: "19.09.2099",
            hakemler: ["AYHAN CEM AKAN", "EMİR EREN"],
            masa_gorevlileri: ["ALPKAN HACIYAKUPOĞLU", "ALTAN CANDAN", "BERFİN DAĞ"],
            saglikcilar: ["NURGÜL DEMİR"], istatistikciler: ["ERSAN KIRAN", "HİLAL ÇİÇEK"],
            gozlemciler: ["RIFAT BAYAR"], sahaKomiserleri: ["ÇETİN SALTAR"],
        });
        const people = [
            { userId: 111, name: "EMİR EREN" }, { userId: 592, name: "ALPKAN HACIYAKUPOĞLU" },
            { userId: 379, name: "ALTAN CANDAN" }, { userId: 203, name: "BERFİN DAĞ" },
            { userId: 364, name: "ALİ CAN YILMAZ" },
        ];
        const out = decideAssignmentOutcomes(input(
            people.map(p => ({
                userId: p.userId, nameInSpreadsheet: p.name,
                match: { id: 231266, contentKey: "ck-darussafaka-1909", macAdi: rowEski.mac_adi, tarih: rowEski.tarih },
            })),
            new Map([["ck-darussafaka-1909", [
                { id: 231266, data: rowEski },
                { id: 231822, data: rowYeni },
            ]]]),
        ));
        const byUser = new Map(out.map(o => [o.userId, o]));
        for (const uid of [111, 592, 379, 203]) {
            assert.equal(byUser.get(uid)!.kind, "ROW_SHIFTED", `user ${uid} ROW_SHIFTED olmalı`);
            assert.equal(byUser.get(uid)!.toMatchId, 231822);
        }
        assert.equal(byUser.get(364)!.kind, "CANCELLED", "Ali Can Yılmaz (çıkarılan) CANCELLED olmalı");
    });
});

// 2026-10-05 regresyonu: ŞEVKİ ENES CAN vakası. Federasyon bir hakemi çıkarıp yerine
// başkasını yazdığında iki satırın kişi sayısı EŞİT kalıyor; eski kod eşitlikte ilk
// (eski) satırı kanonik seçtiği için çıkarılan kişi sonsuza dek KEPT kalıyordu.
describe("kanonik satır seçimi — dosyada fiilen bulunan satır kazanır", () => {
    const eski = md({ hakemler: ["HASAN DEVECİ", "ŞEVKİ ENES CAN"], gozlemciler: ["EBRU ONARAN"] });
    const yeni = md({ hakemler: ["HASAN DEVECİ", "İBRAHİM EMİR YEŞİL"], gozlemciler: ["HEVAL TANER"] });

    // Eski satır (id 100) dosyadan kalkmış, yeni satır (id 200) dosyada duruyor.
    const rows = new Map([["ck1", [
        { id: 100, matchKey: "mkEski", data: eski },
        { id: 200, matchKey: "mkYeni", data: yeni },
    ]]]);
    const inFile = new Set(["mkYeni"]);

    test("çıkarılan hakem → CANCELLED (eski satırda görünse bile)", () => {
        const out = decideAssignmentOutcomes({
            ...input([{ userId: 1, nameInSpreadsheet: "ŞEVKİ ENES CAN",
                match: { id: 100, contentKey: "ck1", macAdi: "A - B", tarih: "07.09.2099" } }], rows),
            currentFileMatchKeys: inFile,
        });
        assert.equal(out[0].kind, "CANCELLED");
    });

    test("kadroda kalan kişi eski satırda kayıtlıysa → yeni satıra ROW_SHIFTED", () => {
        const out = decideAssignmentOutcomes({
            ...input([{ userId: 2, nameInSpreadsheet: "HASAN DEVECİ",
                match: { id: 100, contentKey: "ck1", macAdi: "A - B", tarih: "07.09.2099" } }], rows),
            currentFileMatchKeys: inFile,
        });
        assert.equal(out[0].kind, "ROW_SHIFTED");
        assert.equal(out[0].toMatchId, 200);
    });

    test("yeni satırda zaten kayıtlı kişi → KEPT", () => {
        const out = decideAssignmentOutcomes({
            ...input([{ userId: 3, nameInSpreadsheet: "İBRAHİM EMİR YEŞİL",
                match: { id: 200, contentKey: "ck1", macAdi: "A - B", tarih: "07.09.2099" } }], rows),
            currentFileMatchKeys: inFile,
        });
        assert.equal(out[0].kind, "KEPT");
    });

    test("matchKey bilgisi yoksa eski davranış korunur (kalabalık kadro kazanır)", () => {
        const kalabalik = md({ hakemler: ["HASAN DEVECİ", "ŞEVKİ ENES CAN"], gozlemciler: ["EBRU ONARAN"] });
        const az = md({ hakemler: ["HASAN DEVECİ"] });
        const out = decideAssignmentOutcomes(input(
            [{ userId: 1, nameInSpreadsheet: "ŞEVKİ ENES CAN",
               match: { id: 100, contentKey: "ck1", macAdi: "A - B", tarih: "07.09.2099" } }],
            new Map([["ck1", [{ id: 100, data: kalabalik }, { id: 200, data: az }]]]),
        ));
        assert.equal(out[0].kind, "KEPT");
    });
});

// SUPA-EGRESS (2026-12-11): iptal tespiti sadece contentKeysNeedingRows'un verdiği anahtarların
// satırlarını okur. Kilit: süzülmüş satırlarla karar, tüm satırlarla kararın BİREBİR aynısı.
describe("contentKeysNeedingRows", () => {
    const { contentKeysNeedingRows } = require("../src/db-writer");
    const now = new Date("2026-12-11T12:00:00Z");
    const past = { tarih: "01.12.2026", saat: "16:00" };
    const future = { tarih: "20.12.2026", saat: "16:00" };

    test("dosyadaki (geçmiş dahil) + dosyada olmayan gelecek alınır; dosyada olmayan geçmiş ve null atlanır", () => {
        const keys = contentKeysNeedingRows([
            { contentKey: "inPast", ...past }, { contentKey: "inFuture", ...future },
            { contentKey: "outPast", ...past }, { contentKey: "outFuture", ...future },
            { contentKey: null, ...future }, { contentKey: "inPast", ...past },
        ], new Set(["inPast", "inFuture"]), now);
        assert.deepEqual([...keys].sort(), ["inFuture", "inPast", "outFuture"]);
    });

    test("süzülmüş satırlarla kararlar tüm satırlarla aynı", () => {
        const assignments: AssignmentDecisionInput["assignments"] = [
            { userId: 1, nameInSpreadsheet: "A", match: { id: 1, contentKey: "inPast", macAdi: "x", ...past } },
            { userId: 2, nameInSpreadsheet: "B", match: { id: 2, contentKey: "inPast", macAdi: "x", ...past } }, // eski satır → ROW_SHIFTED
            { userId: 3, nameInSpreadsheet: "C", match: { id: 3, contentKey: "inFuture", macAdi: "y", ...future } }, // kadrodan çıktı → CANCELLED
            { userId: 4, nameInSpreadsheet: "D", match: { id: 4, contentKey: "outPast", macAdi: "z", ...past } },
            { userId: 5, nameInSpreadsheet: "E", match: { id: 5, contentKey: "outFuture", macAdi: "w", ...future } },
            { userId: 6, nameInSpreadsheet: "F", match: { id: 6, contentKey: "movedFuture", macAdi: "v", ...future } },
        ];
        const all = new Map([
            ["inPast", [{ id: 1, data: md({ hakemler: ["A"] }) }, { id: 10, data: md({ hakemler: ["A", "B"] }) }]],
            ["inFuture", [{ id: 3, data: md({ hakemler: ["Q"] }) }]],
            ["outPast", [{ id: 4, data: md({ hakemler: ["D"] }) }]],
            ["outFuture", [{ id: 5, data: md({ hakemler: ["E"] }) }]],
            ["movedFuture", [{ id: 6, data: md({ hakemler: ["F"] }) }]],
        ]);
        const cur = new Set(["inPast", "inFuture"]);
        const needed = new Set(contentKeysNeedingRows(assignments.map(a => ({ ...a.match, saat: a.match.saat ?? null })), cur, now));
        const filtered = new Map([...all].filter(([k]) => needed.has(k)));
        const base = { currentFileContentKeys: cur, movedContentKeys: new Set(["movedFuture"]), now };
        const a = decideAssignmentOutcomes({ assignments, activeRowsByContentKey: all, ...base });
        const b = decideAssignmentOutcomes({ assignments, activeRowsByContentKey: filtered, ...base });
        assert.deepEqual(b, a);
        assert.deepEqual(a.map((d: { kind: string }) => d.kind), ["ROW_SHIFTED", "ROW_SHIFTED", "CANCELLED", "EXPIRED_WINDOW", "CANCELLED", "MOVED"]);
        // CANCELLED bildirimi için gereken satır verisi (matchData) süzülmüş kümede duruyor.
        for (const d of b.filter((x: { kind: string }) => x.kind === "CANCELLED")) assert.ok(needed.has(d.contentKey));
    });
});
