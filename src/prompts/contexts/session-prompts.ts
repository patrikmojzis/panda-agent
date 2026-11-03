import {renderSessionPromptContent} from "../session-prompt-content.js";

const RENDERED_SESSION_PROMPT_SLUGS = ["brief", "memory"] as const;

export interface RenderableSessionPrompt {
  slug: string;
  content: string;
}

export function renderSessionPromptsContext(options: {
  prompts: readonly RenderableSessionPrompt[];
}): string {
  const promptsBySlug = new Map(options.prompts.map((prompt) => [prompt.slug, prompt]));
  return RENDERED_SESSION_PROMPT_SLUGS
    .map((slug) => {
      const stored = promptsBySlug.get(slug)?.content;
      const content = stored ? renderSessionPromptContent(slug, stored) : "";
      return content ? `[${slug}]\n${content}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
}
