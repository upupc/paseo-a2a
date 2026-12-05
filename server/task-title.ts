const prefix = "A2A · ";
const maxLength = 48;

export function taskTitle(text: string, contextId: string): string {
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^(?:>\s*|#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)+/, "");
    const delimiter = /^(\x60{3,}|~{3,})/.exec(trimmed)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter.startsWith(fence) && trimmed === delimiter) fence = undefined;
      continue;
    }
    if (fence || /^!?\[[^\]]*\]\([^)]+\)$/.test(trimmed)) {
      continue;
    }

    const plain = trimmed
      .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
      .replace(/<?(?:https?:\/\/|www\.)[^\s<>，。；！？、]+>?/gi, "")
      .replace(/(\*\*|__|~~|\x60+)(\S(?:.*?\S)?)\1/g, "$2")
      .replace(/\s+/g, " ")
      .trim();
    const sentence = plain.split(/[，。；！？、]|[,;!?]+(?=\s|$)|\.(?=\s|$)/, 1)[0].trim();
    if (!/[\p{L}\p{N}]/u.test(sentence)) continue;

    const characters = Array.from(sentence);
    const limit = maxLength - prefix.length;
    return prefix + (characters.length > limit ? characters.slice(0, limit - 1).join("").trimEnd() + "…" : sentence);
  }
  return prefix + contextId.slice(0, 8);
}
