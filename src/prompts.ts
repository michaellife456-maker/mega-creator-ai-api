
export const CONTENT_PROMPTS: Record<string, string> = {
  caption: "Create an engaging social media caption. Include a strong opening and a natural call to action.",
  
  quote: "Create an original, powerful motivational quote suitable for an Instagram or Facebook post.",
  
  video_script: "Write a short, engaging TikTok or Instagram Reels script with a hook, main message, and closing call to action.",
  
  hashtags: "Generate 10 relevant and useful social media hashtags for the user's topic.",
  
  nursery_rhyme: "Write an original, cheerful nursery rhyme for children aged 1–5. Use simple words, repetition, rhythm, and age-appropriate animal sounds.",
  
  children_story: "Write a short, friendly and educational story for young children. Use simple language, kind characters, and a positive lesson."
};

export function buildPrompt(type: string, topic: string): string {
  const instruction = CONTENT_PROMPTS[type];

  if (!instruction) {
    throw new Error("Unsupported content type");
  }

  return `${instruction}\n\nTopic: ${topic}\n\nReturn only the finished content.`;
}
