export function selectRecentPhotoIds(photoIds: number[]): number[] {
  return photoIds.slice(-6)
}
