import ExcelJS from "exceljs";
import { db } from "../src/db";
import { findAllSpreadsheets, downloadAsXlsx } from "../src/lib/google-drive";
import { parseWorkbook, buildVenueMatchName, isDateLikeMatchName } from "../src/lib/match-parser";
import { computeMatchKey, computeContentKey, parsedRowToMatchData, MATCH_DATA_SELECT } from "../src/db-writer";
import { buildUserAssignments } from "../src/user-matcher";
import { getFolderIdString, getFolderConfig } from "../src/config";

/**
 * OKUL MAÇ ADI GEÇİŞİ (tek seferlik, 2026-11-29).
 *
 * Sorun: Okul E-Tablosunda takım sütunu yok; eski parser maç adına "" ya da tarih metni
 * yazıyordu → farklı salonlarda aynı saatteki maçlar aynı contentKey'e düşüp konsolidasyonla
 * iptal ediliyordu. Yeni parser adı `buildVenueMatchName(salon, grup)` ile kurar.
 *
 * Neden betik: adı değişen her satırın matchKey + contentKey'i de değişir. Yeni bot kodu
 * eski satırları "yok" sanıp herkese İptal + Atama push'u atmasın diye AKTİF satırlar
 * ÖNCEDEN aynı formülle yerinde güncellenir (sonraki senkron birebir aynı anahtarı üretir).
 *
 * SIRA: bot workflow'u durdur → yeni bot kodunu push et → `apply` → workflow'u aç.
 *
 *   npx ts-node scripts/fix-okul-macadi.ts report                 -> SADECE OKUMA
 *   (yerelde Drive anahtarı yoksa her moda: --xlsx <indirilmiş Okul dosyası>)
 *   npx ts-node scripts/fix-okul-macadi.ts apply                  -> aktif satırların adı/anahtarı
 *   npx ts-node scripts/fix-okul-macadi.ts apply --restore-past   -> + geçmişte kaybolan slotları geri aç
 */

const MODE = process.argv[2] === "apply" ? "apply" : "report";
const RESTORE_PAST = process.argv.includes("--restore-past");
const OKUL_FILE_PREFIX = "OKUL İL VE İLÇE";

type Row = Awaited<ReturnType<typeof loadOkulRows>>[number];

// Okul E-Tablosundan gelen tüm satırlar (taslak-okul.gsheet gibi gerçek adlı kaynaklar hariç).
async function loadOkulRows() {
    return db.parsedMatch.findMany({
        where: { ligTuru: "OKUL İL VE İLÇE", kaynakDosya: { startsWith: OKUL_FILE_PREFIX } },
        select: { ...MATCH_DATA_SELECT, matchKey: true, grup: true, tarihDate: true, cancelledAt: true, cancelReason: true, updatedAt: true },
    });
}

function needsFix(r: Row): boolean {
    return !r.macAdi.trim() || isDateLikeMatchName(r.macAdi);
}

// Satırın yeni adı + anahtarları (parser'ın üreteceğiyle birebir aynı formül).
function recompute(r: Row) {
    const macAdi = buildVenueMatchName(r.salon, r.grup);
    const md = parsedRowToMatchData({ ...r, macAdi });
    return { macAdi, md, matchKey: computeMatchKey(md), contentKey: computeContentKey(md) };
}

// Canlı E-Tabloyu YENİ parser'la ayrıştırır (DB'ye yazmaz) → doğrulama için anahtar kümesi.
// Yerelde bot Drive anahtarı yoksa: `--xlsx <dosya>` ile önceden indirilmiş kopya okunur.
async function parseLiveSheet() {
    const xi = process.argv.indexOf("--xlsx");
    if (xi > 0 && process.argv[xi + 1]) {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.readFile(process.argv[xi + 1]);
        return parseWorkbook(wb as never, "OKUL İL VE İLÇE (2026-2027)");
    }
    const { files } = await findAllSpreadsheets([getFolderIdString("current")], getFolderConfig("current").maxDepth);
    const file = files.find(f => f.name.toUpperCase().startsWith(OKUL_FILE_PREFIX));
    if (!file) throw new Error("Okul E-Tablosu güncel klasörde bulunamadı");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(new Uint8Array(await downloadAsXlsx(file.id, file.mimeType, file.resourceKey)) as never);
    return parseWorkbook(wb as never, file.name);
}

async function main() {
    // 1) Canlı dosya yeni parser'la: ad sorunu ve salonlar arası çakışma kalmış mı?
    const live = await parseLiveSheet();
    const liveBad = live.filter(m => !m.mac_adi.trim() || isDateLikeMatchName(m.mac_adi)).length;
    const byContent = new Map<string, Set<string>>();
    for (const m of live) {
        const k = computeContentKey(m);
        if (!byContent.has(k)) byContent.set(k, new Set());
        byContent.get(k)!.add(m.salon ?? "");
    }
    const liveCollisions = [...byContent.values()].filter(s => s.size > 1).length;
    const liveMatchKeys = new Set(live.map(m => computeMatchKey(m)));

    // 2) DB'deki aktif satırlar için plan.
    const rows = await loadOkulRows();
    const active = rows.filter(r => !r.cancelledAt && needsFix(r));
    const takenKeys = new Set(rows.map(r => r.matchKey));
    const plan: { id: number; macAdi: string; matchKey: string; contentKey: string }[] = [];
    const conflicts: number[] = [];
    for (const r of active) {
        const n = recompute(r);
        if (!n.macAdi || (takenKeys.has(n.matchKey) && n.matchKey !== r.matchKey)) { conflicts.push(r.id); continue; }
        takenKeys.add(n.matchKey);
        plan.push({ id: r.id, macAdi: n.macAdi, matchKey: n.matchKey, contentKey: n.contentKey });
    }
    const today = new Date(new Date().toISOString().slice(0, 10));
    const futurePlanned = plan.filter(p => { const r = active.find(a => a.id === p.id)!; return r.tarihDate && r.tarihDate >= today; });
    const futureInSheet = futurePlanned.filter(p => liveMatchKeys.has(p.matchKey)).length;

    // 3) Geçmişte kaybolan slotlar: (tarih, saat, salon) için hiç aktif satır yok, kişili.
    const slotKey = (r: Row) => `${r.tarihDate?.toISOString().slice(0, 10)}|${r.saat ?? ""}|${r.salon ?? ""}`;
    const activeSlots = new Set(rows.filter(r => !r.cancelledAt).map(slotKey));
    const lostPast = new Map<string, Row>();
    for (const r of rows) {
        if (!r.cancelledAt || !r.tarihDate || r.tarihDate >= today || activeSlots.has(slotKey(r))) continue;
        if ([...r.hakemler, ...r.masaGorevlileri].filter(n => n.trim() && n.trim() !== "*").length === 0) continue;
        const prev = lostPast.get(slotKey(r));
        if (!prev || prev.updatedAt < r.updatedAt) lostPast.set(slotKey(r), r);
    }

    console.table([{
        canli_satir: live.length, canli_bozuk_ad: liveBad, canli_salon_cakismasi: liveCollisions,
        db_duzeltilecek_aktif: active.length, plan: plan.length, cakisma_atlanan: conflicts.length,
        gelecek_plan: futurePlanned.length, gelecek_sheet_ile_ayni_anahtar: futureInSheet,
        gecmis_kayip_slot: lostPast.size,
    }]);
    console.table(plan.slice(0, 8).map(p => ({ id: p.id, yeni_ad: p.macAdi })));
    if (lostPast.size) console.table([...lostPast.values()].map(r => ({ id: r.id, tarih: r.tarih, saat: r.saat, salon: r.salon, neden: r.cancelReason })));
    if (conflicts.length) console.log("Çakışma nedeniyle atlanan id'ler:", conflicts.join(","));

    if (MODE !== "apply") { console.log("\nRAPOR modu — hiçbir şey yazılmadı."); return; }

    // 4) Uygula: aktif satırların adı + anahtarları tek transaction'da.
    await db.$transaction(plan.map(p => db.parsedMatch.update({
        where: { id: p.id }, data: { macAdi: p.macAdi, matchKey: p.matchKey, contentKey: p.contentKey },
    })));
    console.log(`Güncellendi: ${plan.length} aktif satır`);

    if (!RESTORE_PAST || lostPast.size === 0) return;
    // 5) Geçmiş kayıp slotları geri aç + atamaları normal eşleyiciyle yeniden kur (push GÖNDERİLMEZ).
    for (const r of lostPast.values()) {
        const n = recompute(r);
        if (takenKeys.has(n.matchKey)) { console.log("Atlandı (anahtar dolu):", r.id); continue; }
        takenKeys.add(n.matchKey);
        await db.parsedMatch.update({
            where: { id: r.id },
            data: { macAdi: n.macAdi, matchKey: n.matchKey, contentKey: n.contentKey, cancelledAt: null, cancelReason: null },
        });
        const { assignmentCount } = await buildUserAssignments([n.md], [r.id]);
        console.log(`Geri açıldı: #${r.id} ${r.tarih} ${r.saat} ${r.salon} — ${assignmentCount} atama`);
    }
}

main()
    .catch(e => { console.error(e); process.exitCode = 1; })
    .finally(() => db.$disconnect());
