function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parse input pesan discord untuk mention Altair (@Altair) atau prefix command
 *
 * Contoh:
 * - "<@123456789> tolong QC ini" -> { args: "tolong QC ini", isMention: true }
 * - "<@!123456789> /kolase" -> { args: "/kolase", isMention: true }
 * - "<@123456789>" (hanya mention) -> { args: "", isMention: true }
 * - "!chat halo" (jika prefix dikonfigurasi) -> { args: "halo", isMention: false }
 *
 * @param {string} content Pesan teks Discord
 * @param {string | { botId?: string, prefix?: string }} [options]
 * @returns {{ args: string, isMention?: boolean } | null}
 */
export function parseCommand(content, options = {}) {
  if (typeof content !== 'string') return null;

  let botId = null;
  let prefix = '!chat';

  if (typeof options === 'string') {
    prefix = options;
  } else if (options && typeof options === 'object') {
    botId = options.botId || null;
    if (options.prefix !== undefined) {
      prefix = options.prefix;
    } else if (botId) {
      prefix = null;
    }
  }

  // 1. Cek mention Altair jika botId diberikan
  if (botId) {
    const safeId = escapeRegExp(botId);
    const mentionRegex = new RegExp(`<@!?${safeId}>`, 'i');
    if (mentionRegex.test(content)) {
      const cleaned = content
        .replace(new RegExp(`<@!?${safeId}>`, 'gi'), '')
        .replace(/[ \t]+/g, ' ')
        .split('\n')
        .map((line) => line.trim())
        .join('\n')
        .trim();
      return { args: cleaned, isMention: true };
    }
  }

  // 2. Cek prefix jika ada dan bukan '@mention'
  if (prefix && prefix !== '@mention') {
    const trimmedPrefix = prefix.trim();
    const contentTrimmed = content.trimStart();
    if (trimmedPrefix && contentTrimmed.toLowerCase().startsWith(trimmedPrefix.toLowerCase())) {
      const rest = contentTrimmed.slice(trimmedPrefix.length);
      if (rest.length === 0 || /^\s/.test(rest)) {
        return { args: rest.trim() };
      }
    }
  }

  return null;
}
