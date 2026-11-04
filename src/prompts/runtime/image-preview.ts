/** Explain coordinate changes without replacing the source artifact. */
export function renderImagePreviewNotice(originalWidth: number, originalHeight: number, width: number, height: number): string {
  return `Attached image preview resized from ${originalWidth} x ${originalHeight} to ${width} x ${height} to fit model image limits. The original file is unchanged. Coordinates refer to the preview; crop the original file and view the crop for fine detail.`;
}
