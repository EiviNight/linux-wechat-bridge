export function chunkReply(text, maxChars = 1500) {
  if (!Number.isSafeInteger(maxChars) || maxChars <= 0) maxChars = 1800;
  const clean = String(text ?? '').trim();
  if (!clean) return [];
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return [clean];

  const chunks = [];
  let offset = 0;
  while (chars.length - offset > maxChars) {
    const slice = chars.slice(offset, offset + maxChars).join('');
    let splitAt = slice.lastIndexOf('\n\n');
    if (splitAt < Math.floor(slice.length * 0.4)) {
      splitAt = slice.lastIndexOf('\n');
    }
    if (splitAt <= 0 || splitAt < Math.floor(slice.length * 0.3)) {
      splitAt = slice.length;
    }
    const prefix = slice.slice(0, splitAt);
    const piece = prefix.trim();
    if (piece) chunks.push(piece);
    const consumed = splitAt === slice.length ? maxChars : Array.from(prefix).length;
    offset += Math.max(1, consumed);
    while (offset < chars.length && !chars[offset].trim()) offset++;
  }

  const remaining = chars.slice(offset).join('').trim();
  if (remaining) chunks.push(remaining);
  return chunks;
}
