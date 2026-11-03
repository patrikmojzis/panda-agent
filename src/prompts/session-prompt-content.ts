export const MAX_SESSION_PROMPT_CHARS = 32_000;

/** Bounds legacy prompt projection without changing the stored original. */
export function renderSessionPromptContent(slug: string, content: string): string {
  const trimmed = content.trim();
  if (trimmed.length <= MAX_SESSION_PROMPT_CHARS) return trimmed;

  const notice = `\n\n[Oversized ${slug} prompt: middle omitted from model context; stored original unchanged. Read it with \`panda session prompt current read ${slug} --raw\` redirected to a file, then inspect bounded excerpts. Shorten this slot to at most ${MAX_SESSION_PROMPT_CHARS} characters.]\n\n`;
  const available = MAX_SESSION_PROMPT_CHARS - notice.length;
  const head = Math.floor(available / 2);
  return trimmed.slice(0, head) + notice + trimmed.slice(-(available - head));
}
