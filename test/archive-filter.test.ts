import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { isArchiveOfActiveSeason } from "../src/lib/archive-filter";

describe("isArchiveOfActiveSeason", () => {
    test("aktif sezon klasöründeki ARŞİV kopyası true", () => {
        assert.equal(isArchiveOfActiveSeason("ARŞİV 2026-2027 Yerel Lig", "2026-2027", "2026-2027"), true);
        assert.equal(isArchiveOfActiveSeason("ARSİV liste", "2026-2027", "2026-2027"), true);
    });
    test("geçmiş sezonun arşivi false (etkilenmez)", () => {
        assert.equal(isArchiveOfActiveSeason("ARŞİV 2024-2025", "2024-2025", "2026-2027"), false);
    });
    test("canlı dosya adı ARŞİV içermiyorsa false", () => {
        assert.equal(isArchiveOfActiveSeason("Yerel Lig Atamaları", "2026-2027", "2026-2027"), false);
    });
    test("sezon anahtarı yoksa false (güvenli taraf: dosya işlenir)", () => {
        assert.equal(isArchiveOfActiveSeason("ARŞİV x", null, "2026-2027"), false);
        assert.equal(isArchiveOfActiveSeason("ARŞİV x", undefined, undefined), false);
    });
});
