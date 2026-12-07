import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { nameMatches, fuzzyNameMatch } from "../src/lib/match-parser";

describe("nameMatches", () => {
    test("tam eşleşen ad-soyad true döner", () => {
        assert.equal(nameMatches("Ali Veli", "Ali", "Veli"), true);
    });

    test("ad-soyad sırası ters olsa da eşleşir", () => {
        assert.equal(nameMatches("Veli Ali", "Ali", "Veli"), true);
    });

    test("büyük Türkçe karakterler küçük harfe normalize edilerek eşleşir", () => {
        assert.equal(nameMatches("ŞÜKRÜ ÖZTÜRK", "şükrü", "öztürk"), true);
    });

    test("tek harflik yazım hatası (Levenshtein ≤ 1, yeterince uzun kelimede) eşleşir", () => {
        assert.equal(nameMatches("Ahmet Yilmaz", "Ahmet", "Yılmaz"), true);
    });

    test("soyad tamamen farklıysa eşleşmez", () => {
        assert.equal(nameMatches("Ali Kaya", "Ali", "Veli"), false);
    });

    test("boş hücre adı için false döner", () => {
        assert.equal(nameMatches("", "Ali", "Veli"), false);
    });

    test("3 karakterden kısa hücre adı için false döner", () => {
        assert.equal(nameMatches("Al", "Ali", "Veli"), false);
    });

    test("firstName veya lastName boşsa false döner", () => {
        assert.equal(nameMatches("Ali Veli", "", "Veli"), false);
        assert.equal(nameMatches("Ali Veli", "Ali", ""), false);
    });
});

describe("fuzzyNameMatch", () => {
    test("gerçek vaka: birleşik ad (GENÇOSMAN) boşluklu profil adıyla (GENÇ OSMAN) eşleşir", () => {
        assert.equal(fuzzyNameMatch("GENÇOSMAN KOCAEREN", "GENÇ OSMAN", "KOCAEREN"), true);
    });

    test("nameMatches'in kelime-uzunluk farkı yüzünden elediği durumu fuzzyNameMatch yakalar", () => {
        assert.equal(nameMatches("GENÇOSMAN KOCAEREN", "GENÇ OSMAN", "KOCAEREN"), false);
    });

    test("tek harflik yazım hatası (17 harfte 1 hata, ~%94 benzerlik) eşleşir", () => {
        assert.equal(fuzzyNameMatch("Ahmet Kocaereen", "Ahmet", "Kocaeren"), true);
    });

    test("farklı iki kişi eşiğin altında kalır, eşleşmez", () => {
        assert.equal(fuzzyNameMatch("Mehmet Yıldız", "Ahmet", "Yıldırım"), false);
    });

    test("boş alanlar için false döner", () => {
        assert.equal(fuzzyNameMatch("", "Ali", "Veli"), false);
        assert.equal(fuzzyNameMatch("Ali Veli", "", "Veli"), false);
    });

    test("çok kısa isimlerde yükseltilmiş eşik uygulanır (kısa+farklı isim eşleşmez)", () => {
        assert.equal(fuzzyNameMatch("Ali Su", "Ali", "So"), false);
    });
});

// Atamalar tablosu Excel sırasıyla gösteriliyor — parser her maça kaynak sekme
// adını ve Excel'deki GERÇEK satır numarasını (boş satırlar atlansa bile) yazmalı.
describe("parseWorkbook kaynak satır bilgisi", () => {
    test("sekme adı ve Excel satır numarası maça yazılır", async () => {
        const ExcelJS = (await import("exceljs")).default;
        const { parseWorkbook } = await import("../src/lib/match-parser");
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet("U14 ERKEK");
        ws.getRow(1).values = ["TARİH", "SAAT", "SALON", "A TAKIMI", "B TAKIMI", "HAKEM", "HAKEM"];
        ws.getRow(2).values = ["01.11.2026", "10:00", "SALON X", "ALFA SK", "BETA SK", "Ali Veli", "Can Kaya"];
        // 3. satır bilinçli olarak boş — numara 4 olarak korunmalı
        ws.getRow(4).values = ["01.11.2026", "12:00", "SALON X", "GAMA SK", "DELTA SK", "Ali Veli", "Can Kaya"];
        const matches = parseWorkbook(wb as any, "1.HAFTA YEREL LİG.xlsx");
        assert.equal(matches.length, 2);
        assert.equal(matches[0].kaynak_sekme, "U14 ERKEK");
        assert.equal(matches[0].kaynak_satir, 2);
        assert.equal(matches[1].kaynak_satir, 4);
    });
});

// 2026-11-29: Okul E-Tablosunda takım sütunu yok → maç adı salon (+ grup) olur;
// aynı tarih+saatte farklı salonlar ayrı contentKey alır (eskiden çakışıp iptal ediliyordu).
describe("Okul — takım sütunu olmayan dosya", async () => {
    const ExcelJS = (await import("exceljs")).default;
    const { parseWorkbook, buildVenueMatchName, isDateLikeMatchName, parseTurkishTextDate } = await import("../src/lib/match-parser");
    const { computeContentKey } = await import("../src/db-writer");

    function okulWorkbook() {
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet("Sayfa1");
        ws.addRow([0, "SAAT", "SALON", "ORGANİZASYON", "GRUP", "HAKEM", "HAKEM", "MASA GÖREVLİSİ", "MASA GÖREVLİSİ"]);
        ws.addRow(["30 Kasım 2026 Pazartesi", "10:00", "MALTEPE GSİM", "MALTEPE GSİM", "GE", "ALİ VELİ", "CAN KAYA", "AYŞE NUR", "EDA SU"]);
        ws.addRow(["30.11.2026", "10:00", "ARNAVUTKÖY GSİM", "ARNAVUTKÖY GSİM", "GRUP", "MEHMET ÖZ", "DENİZ AK", "SELİN AY", "BORA UZ"]);
        return wb;
    }

    test("maç adı tarih değil salon (+ grup) olur", () => {
        const ms = parseWorkbook(okulWorkbook(), "OKUL İL VE İLÇE (2026-2027)");
        assert.equal(ms.length, 2);
        assert.equal(ms[0].mac_adi, "MALTEPE GSİM - GE");
        assert.equal(ms[1].mac_adi, "ARNAVUTKÖY GSİM");
        assert.equal(ms[0].ligTuru, "OKUL İL VE İLÇE");
    });

    test("aynı tarih+saat, farklı salon → farklı contentKey", () => {
        const ms = parseWorkbook(okulWorkbook(), "OKUL İL VE İLÇE (2026-2027)");
        // İkinci satırın tarihi metin değil sayısal; ikisini aynı tarihe eşitleyip yalnız salon farkını sına.
        const a = { ...ms[0], tarih: "30.11.2026" };
        const b = { ...ms[1], tarih: "30.11.2026" };
        assert.notEqual(computeContentKey(a), computeContentKey(b));
    });

    test("yardımcılar", () => {
        assert.equal(isDateLikeMatchName("23 Kasım 2026 Pazartesi"), true);
        assert.equal(isDateLikeMatchName("30.11.2026"), true);
        assert.equal(isDateLikeMatchName("Mon Nov 30 2026 03:00:00 GMT+0300"), true);
        assert.equal(isDateLikeMatchName("FENERBAHÇE - ANADOLU EFES"), false);
        assert.equal(buildVenueMatchName("  X  SALONU ", "GRUP"), "X SALONU");
        assert.equal(buildVenueMatchName("", "GE"), "");
    });

    // 2026-11-30: yazıyla girilmiş tarih önceki satırın tarihini almamalı (30 Ara → 29 Ara hatası).
    test("yazıyla girilmiş tarih kendi gününü alır, önceki satırdan miras almaz", () => {
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet("Sayfa1");
        ws.addRow([0, "SAAT", "SALON", "ORGANİZASYON", "GRUP", "HAKEM"]);
        ws.addRow(["29.12.2026", "10:00", "BAĞCILAR GSİM", "BAĞCILAR GSİM", "GRUP", ""]);
        ws.addRow(["29 Aralık 2026 Pazartesi", "10:00", "TEB ATAŞEHİR", "ATAŞEHİR GSİM", "GE", ""]);
        ws.addRow(["30 Aralık 2026 Pazartesi", "10:00", "TEB ATAŞEHİR", "ATAŞEHİR GSİM", "GE", ""]);
        ws.addRow(["7 aralık 2026", "11:00", "MİMAR SİNAN", "X", "GE", ""]);
        const ms = parseWorkbook(wb, "OKUL İL VE İLÇE (2026-2027)");
        assert.deepEqual(ms.map(m => m.tarih), ["29.12.2026", "29.12.2026", "30.12.2026", "07.12.2026"]);
        assert.notEqual(computeContentKey(ms[1]), computeContentKey(ms[2]));
    });

    // 2026-12-07: başlık tüm sütunlara yayılınca (eşlenmemiş sütun yok) maç adı boş kalıyordu
    // ve salon yedeğine gelmeden satır atlanıyordu → dosyadan 0 maç.
    test("tüm sütunlar rol başlığıyla doluysa da maç salondan kurulur", () => {
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet("Sayfa1");
        ws.addRow(["TARİH", "SAAT", "SALON", "ORGANİZASYON", "GRUP", "HAKEM", "HAKEM", "MASA GÖREVLİSİ", "MASA GÖREVLİSİ", "MASA GÖREVLİSİ"]);
        ws.addRow(["08.12.2026", "10:00", "NURİ CINGILLIOĞLU LİSESİ", "ATAŞEHİR GSİM", "YE", "ALİ VELİ", "CAN KAYA", "AYŞE NUR", "", ""]);
        const ms = parseWorkbook(wb, "OKUL İL VE İLÇE (2026-2027)");
        assert.equal(ms.length, 1);
        assert.equal(ms[0].mac_adi, "NURİ CINGILLIOĞLU LİSESİ - YE");
    });

    test("ilk satır yazıyla tarihliyse tarih boş kalmaz", () => {
        const ms = parseWorkbook(okulWorkbook(), "OKUL İL VE İLÇE (2026-2027)");
        assert.equal(ms[0].tarih, "30.11.2026");
        assert.equal(ms[1].tarih, "30.11.2026");
    });

    test("parseTurkishTextDate", () => {
        assert.equal(parseTurkishTextDate("30 Aralık 2026 Pazartesi"), "30.12.2026");
        assert.equal(parseTurkishTextDate(" 7 KASIM 2026"), "07.11.2026");
        assert.equal(parseTurkishTextDate("1 Şubat 2027 Pazartesi"), "01.02.2027");
        assert.equal(parseTurkishTextDate("Maç 7 Aralık 2026'da ertelendi"), "");
        assert.equal(parseTurkishTextDate("7 Aralık"), "");
        assert.equal(parseTurkishTextDate("32 Aralık 2026"), "");
        assert.equal(parseTurkishTextDate("7 Foo 2026"), "");
        assert.equal(parseTurkishTextDate("12345"), "");
        assert.equal(parseTurkishTextDate(""), "");
    });
});
