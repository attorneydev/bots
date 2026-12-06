// Pure (no DOM): pull the last ```bot-draft block out of a bot message.
export function extractDraft(text) {
  const all = [...String(text ?? '').matchAll(/```bot-draft[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g)];
  if (!all.length) return null;
  try {
    const d = JSON.parse(all[all.length - 1][1]);
    return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
  } catch { return null; }
}
