import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { matchDataRowFingerprint, planActiveRowReuse, FINGERPRINT_SQL, FingerprintRow } from "../src/lib/active-row-reuse";
import { assignmentsNeedingWrite } from "../src/user-matcher";
import type { MatchDataRow } from "../src/db-writer";

// SUPA-EGRESS (2026-12-11): iptal tespiti bellekteki satırı ancak parmak izi DB'dekiyle birebir
// aynıysa kullanır; aksi halde tam okur. Bu testler "farklı veri asla aynı parmak izini almaz" ve
// "eşleşmeyen satır DB'den okunur" kurallarını kilitler. SQL ↔ JS birebirliği canlı DB'de
// salt-okuma betiğiyle doğrulandı (docs/bot/TEST.md).
const base: MatchDataRow = {
    macAdi: "A - B", tarih: "12.12.2026", saat: "19:00", salon: "Salon", kategori: "U16",
    altKategori: null, hafta: 3, sezon: "2026-2027", ligTuru: "YEREL", kaynakDosya: "dosya.xlsx",
    hakemler: ["Ali Veli", "Can Su"], masaGorevlileri: ["Ece"], saglikcilar: [],
    istatistikciler: [], gozlemciler: [], sahaKomiserleri: [],
};

describe("matchDataRowFingerprint", () => {
    test("aynı veri aynı iz", () => {
        assert.equal(matchDataRowFingerprint(base), matchDataRowFingerprint({ ...base, hakemler: [...base.hakemler] }));
    });

    test("her alan değişikliği izi değiştirir", () => {
        const fp = matchDataRowFingerprint(base);
        const variants: Partial<MatchDataRow>[] = [
            { macAdi: "A - C" }, { tarih: "13.12.2026" }, { saat: null }, { salon: "" }, { kategori: "U18" },
            { altKategori: "" }, { hafta: null }, { hafta: 4 }, { sezon: null }, { ligTuru: "OKUL" },
            { kaynakDosya: "x.xlsx" }, { hakemler: ["Can Su", "Ali Veli"] }, { masaGorevlileri: [] },
            { saglikcilar: ["Ece"] }, { istatistikciler: [""] }, { gozlemciler: ["X"] }, { sahaKomiserleri: ["Y"] },
        ];
        for (const v of variants) assert.notEqual(matchDataRowFingerprint({ ...base, ...v }), fp, JSON.stringify(v));
    });

    test("null ile boş metin, sınır kaydırma ve dizi bölme ayrışır", () => {
        assert.notEqual(matchDataRowFingerprint({ ...base, saat: null }), matchDataRowFingerprint({ ...base, saat: "" }));
        assert.notEqual(
            matchDataRowFingerprint({ ...base, macAdi: "AB", tarih: "C" }),
            matchDataRowFingerprint({ ...base, macAdi: "A", tarih: "BC" }),
        );
        assert.notEqual(
            matchDataRowFingerprint({ ...base, hakemler: ["a", "b"] }),
            matchDataRowFingerprint({ ...base, hakemler: ["ab"] }),
        );
        assert.notEqual(
            matchDataRowFingerprint({ ...base, hakemler: ["x"], masaGorevlileri: [] }),
            matchDataRowFingerprint({ ...base, hakemler: [], masaGorevlileri: ["x"] }),
        );
    });

    test("SQL ikizi tüm alanları aynı sırayla içerir", () => {
        const order = ["macAdi", "tarih", "saat", "salon", "kategori", "altKategori", "hafta", "sezon", "ligTuru", "kaynakDosya",
            "hakemler", "masaGorevlileri", "saglikcilar", "istatistikciler", "gozlemciler", "sahaKomiserleri"];
        let last = -1;
        for (const col of order) {
            const at = FINGERPRINT_SQL.indexOf(`"${col}"`);
            assert.ok(at > last, `${col} sırası`);
            last = at;
        }
    });
});

describe("planActiveRowReuse", () => {
    const fpRow = (id: number, matchKey: string, data: MatchDataRow, driveFileId = 1): FingerprintRow => ({
        id, matchKey, driveFileId, contentKey: "ck", fp: matchDataRowFingerprint(data),
    });

    test("iz eşleşirse bellekten, eşleşmezse DB'den; sıra korunur", () => {
        const changedInDb = { ...base, hakemler: ["Başka"] };
        const rows = [fpRow(10, "k1", base), fpRow(11, "k2", changedInDb), fpRow(12, "yok", base, 2)];
        const memory = new Map([["k1", [base]], ["k2", [base]]]);
        const { resolved, fetchIds } = planActiveRowReuse(rows, memory);
        assert.deepEqual(fetchIds, [11, 12]);
        assert.equal(resolved.length, 3);
        assert.equal(resolved[0]?.id, 10);
        assert.deepEqual(resolved[0]?.hakemler, base.hakemler);
        assert.equal(resolved[1], null);
        assert.equal(resolved[2], null);
    });

    test("aynı matchKey'li birden çok aday: izi tutan seçilir", () => {
        const other = { ...base, saglikcilar: ["Doktor"] };
        const { resolved, fetchIds } = planActiveRowReuse([fpRow(5, "k", other)], new Map([["k", [base, other]]]));
        assert.deepEqual(fetchIds, []);
        assert.deepEqual(resolved[0]?.saglikcilar, ["Doktor"]);
    });

    test("bellekteki ekstra alanlar sonuca sızmaz", () => {
        const mem = { ...base, grup: "G1", kaynakSatir: 7, tarihDate: new Date() } as MatchDataRow;
        const { resolved } = planActiveRowReuse([fpRow(1, "k", base)], new Map([["k", [mem]]]));
        assert.equal("grup" in (resolved[0] ?? {}), false);
        assert.equal("kaynakSatir" in (resolved[0] ?? {}), false);
    });
});

describe("assignmentsNeedingWrite", () => {
    const a = (userId: number, matchId: number, role = "hakem", nameInSpreadsheet = "Ali") => ({ userId, matchId, role, nameInSpreadsheet });

    test("yeni ve değişen yazılır, birebir aynı atlanır, sıra korunur", () => {
        const stored = new Map([
            ["1:10", { role: "hakem", nameInSpreadsheet: "Ali" }],
            ["2:10", { role: "hakem", nameInSpreadsheet: "Veli" }],
            ["3:10", { role: "hakem", nameInSpreadsheet: "Can" }],
        ]);
        const out = assignmentsNeedingWrite([a(1, 10), a(2, 10, "masa", "Veli"), a(4, 10), a(3, 10, "hakem", "CAN")], stored);
        assert.deepEqual(out.map(x => x.userId), [2, 4, 3]);
    });

    test("aynı kişi+maç turda iki kez geçiyorsa ikisi de yazılır", () => {
        const stored = new Map([["1:10", { role: "hakem", nameInSpreadsheet: "Ali" }]]);
        const out = assignmentsNeedingWrite([a(1, 10), a(1, 10, "masa")], stored);
        assert.equal(out.length, 2);
    });
});

// loadActiveRowsForContentKeys: DB sahtesiyle — izi tutan satır bellekten, tutmayan DB'den;
// çıktı sırası parmak izi sorgusunun sırası; iki sorgu arasında silinen satır atlanır.
describe("loadActiveRowsForContentKeys", () => {
    const { loadActiveRowsForContentKeys, toParsedMatchRow, computeMatchKey, computeContentKey } = require("../src/db-writer");
    const match = {
        mac_adi: "A - B", tarih: "12.12.2026", saat: "19:00", salon: "Salon", kategori: "U16", ligTuru: "YEREL",
        hafta: 3, hakemler: ["Ali Veli"], masa_gorevlileri: [], saglikcilar: [], istatistikciler: [],
        gozlemciler: [], sahaKomiserleri: [], kaynak_dosya: "dosya.xlsx",
    };
    const mk = computeMatchKey(match);
    const ck = computeContentKey(match);
    const memRow = toParsedMatchRow(match, 7, "2026-2027");
    const dbRow = (id: number) => ({ ...base, id, matchKey: `k${id}`, driveFileId: 9, contentKey: ck, macAdi: `DB${id}` });

    function fakeClient(fp: FingerprintRow[], full: ReturnType<typeof dbRow>[]) {
        const calls: { raw: number; findManyArgs: unknown[] } = { raw: 0, findManyArgs: [] };
        const client = {
            $queryRawUnsafe: async () => { calls.raw++; return fp; },
            parsedMatch: { findMany: async (args: { where: { id?: { in: number[] } } }) => {
                calls.findManyArgs.push(args);
                const ids = args.where.id?.in;
                return ids ? full.filter(r => ids.includes(r.id)) : full;
            } },
        };
        return { client, calls };
    }

    test("izi tutan bellekten, tutmayan DB'den; sıra korunur; silinen atlanır", async () => {
        const fp: FingerprintRow[] = [
            { id: 1, matchKey: "k1", driveFileId: 9, contentKey: ck, fp: "x" },
            { id: 2, matchKey: mk, driveFileId: 7, contentKey: ck, fp: matchDataRowFingerprint(memRow) },
            { id: 3, matchKey: "k3", driveFileId: 9, contentKey: ck, fp: "y" }, // arada silindi
            { id: 4, matchKey: mk, driveFileId: 7, contentKey: ck, fp: "z" },   // aynı matchKey, iz farklı
        ];
        const { client, calls } = fakeClient(fp, [dbRow(4), dbRow(1)]);
        const out = await loadActiveRowsForContentKeys([ck], 7, [match], "2026-2027", client);
        assert.deepEqual(out.map((r: { id: number }) => r.id), [1, 2, 4]);
        assert.equal(out[0].macAdi, "DB1");
        assert.equal(out[1].macAdi, "A - B");
        assert.equal(out[1].driveFileId, 7);
        assert.equal(out[2].macAdi, "DB4");
        assert.deepEqual(Object.keys(out[1]).sort(), Object.keys(dbRow(0)).sort(), "fazladan alan sızmaz");
        assert.equal(calls.raw, 1);
        assert.deepEqual((calls.findManyArgs[0] as { where: { id: { in: number[] } } }).where.id.in, [1, 3, 4]);
    });

    test("hepsi bellekten → ikinci sorgu yok", async () => {
        const fp: FingerprintRow[] = [{ id: 2, matchKey: mk, driveFileId: 7, contentKey: ck, fp: matchDataRowFingerprint(memRow) }];
        const { client, calls } = fakeClient(fp, []);
        const out = await loadActiveRowsForContentKeys([ck], 7, [match], "2026-2027", client);
        assert.equal(out.length, 1);
        assert.equal(calls.findManyArgs.length, 0);
    });

    test("sezon yoksa eski tam okuma, iz sorgusu yok", async () => {
        const { client, calls } = fakeClient([], [dbRow(1)]);
        const out = await loadActiveRowsForContentKeys([ck], 7, [match], undefined, client);
        assert.equal(out.length, 1);
        assert.equal(calls.raw, 0);
    });
});
