import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { runPerKeyInBatches } from "../src/lib/per-key-batches";

// Kadro taşıma (db-writer ROW_SHIFTED) zamanlama kuralı: aynı kişi sıralı, kişiler arası en fazla 5 paralel,
// sonuç orijinal sırada. CLAUDE.md § 7'de "gevşetilmez" — bu test kilitler.
describe("runPerKeyInBatches", () => {
    const tick = () => new Promise(r => setTimeout(r, 1));

    test("aynı anahtarın işleri asla üst üste binmez ve orijinal sırayla koşar", async () => {
        const items = [
            { user: 1, n: "a" }, { user: 2, n: "b" }, { user: 1, n: "c" }, { user: 3, n: "d" }, { user: 1, n: "e" },
        ];
        const running = new Map<number, number>();
        const orderByUser = new Map<number, string[]>();
        await runPerKeyInBatches(items, i => i.user, 5, async i => {
            running.set(i.user, (running.get(i.user) ?? 0) + 1);
            assert.equal(running.get(i.user), 1, `kişi ${i.user} için eşzamanlı iş`);
            await tick();
            orderByUser.set(i.user, [...(orderByUser.get(i.user) ?? []), i.n]);
            running.set(i.user, running.get(i.user)! - 1);
        });
        assert.deepEqual(orderByUser.get(1), ["a", "c", "e"]);
    });

    test("aynı anda en fazla batchSize farklı anahtar çalışır", async () => {
        const items = Array.from({ length: 12 }, (_, i) => i);
        let active = 0, peak = 0;
        await runPerKeyInBatches(items, i => i, 5, async () => {
            active++; peak = Math.max(peak, active);
            await tick();
            active--;
        });
        assert.equal(peak, 5);
    });

    test("farklı anahtarlar gerçekten paralel koşar (sıralı değil)", async () => {
        let active = 0, peak = 0;
        await runPerKeyInBatches([1, 2, 3], i => i, 5, async () => {
            active++; peak = Math.max(peak, active);
            await tick();
            active--;
        });
        assert.equal(peak, 3);
    });

    test("sonuç orijinal girdi sırasında; undefined (hata alan karar) yerinde kalır", async () => {
        const items = [{ u: 2, v: 10 }, { u: 1, v: 20 }, { u: 2, v: 30 }, { u: 1, v: -1 }];
        const res = await runPerKeyInBatches(items, i => i.u, 5, async i => {
            await new Promise(r => setTimeout(r, i.u === 2 ? 3 : 1)); // farklı bitiş sırası
            return i.v < 0 ? undefined : i.v;
        });
        assert.deepEqual(res, [10, 20, 30, undefined]);
    });

    test("boş girdi", async () => {
        assert.deepEqual(await runPerKeyInBatches([], () => 0, 5, async () => 1), []);
    });
});
