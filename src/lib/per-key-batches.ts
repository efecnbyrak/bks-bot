// Anahtar bazında sıralı, anahtarlar arasında sınırlı paralel çalıştırıcı (2026-12-08).
// Neden var: kadro taşımada (db-writer → detectAndMarkCancelledMatches) aynı kişinin iki taşıması
// aynı anda koşarsa "hedefte zaten atama var mı" kontrolü yarışır (çift atama / tekil anahtar hatası,
// "ödendi" işareti kaybı). Kural: aynı anahtarın işleri ORİJİNAL sırayla tek tek; en fazla `batchSize`
// farklı anahtar aynı anda (DB havuz limiti 5). Sonuç dizisi girdinin orijinal sırasındadır.
// Saf zamanlama — iş mantığı `worker`'da; worker hata atarsa tüm çağrı reddedilir (çağıran yakalar).
export async function runPerKeyInBatches<T, K, R>(
    items: T[],
    keyOf: (item: T) => K,
    batchSize: number,
    worker: (item: T) => Promise<R>,
): Promise<R[]> {
    const results: R[] = new Array(items.length);
    const indexesByKey = new Map<K, number[]>();
    items.forEach((item, i) => {
        const key = keyOf(item);
        const list = indexesByKey.get(key) ?? [];
        list.push(i);
        indexesByKey.set(key, list);
    });
    const groups = [...indexesByKey.values()];
    for (let g = 0; g < groups.length; g += batchSize) {
        await Promise.all(groups.slice(g, g + batchSize).map(async indexes => {
            for (const idx of indexes) results[idx] = await worker(items[idx]);
        }));
    }
    return results;
}
