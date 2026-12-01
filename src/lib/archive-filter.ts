// Aktif sezonun "ARŞİV ..." kopyası mı? Federasyon içinde bulunduğumuz sezonun bir arşiv kopyasını
// arşiv klasöründe de tutuyor; canlı dosya güncel klasörde zaten var. Bu kopya hiç işlenmediği
// (DB'ye `drive_files` kaydı yazılmadığı) için change-detector her turda onu "yeni dosya" sayıyordu.
// Süzme orchestrator'da detectChanges'ten ÖNCE yapılır. Geçmiş sezonların arşivleri etkilenmez.
export function isArchiveOfActiveSeason(
    fileName: string,
    folderSeasonKey: string | null | undefined,
    activeSeasonKey: string | null | undefined,
): boolean {
    return /AR[ŞS]İ?V/i.test(fileName) && !!folderSeasonKey && folderSeasonKey === activeSeasonKey;
}
