// Pure (no DOM): pull the last ```bot-draft block out of a bot message.
export function extractDraft(text) {
  const all = [...String(text ?? '').matchAll(/```bot-draft[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g)];
  if (!all.length) return null;
  try {
    const d = JSON.parse(all[all.length - 1][1]);
    return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
  } catch { return null; }
}

// Message text without the ```bot-draft block(s) (the card replaces them).
export const stripDraft = text => String(text ?? '').replace(/```bot-draft[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*```[ \t]*/g, '').replace(/\n{3,}/g, '\n\n').trim();

// Read-only tile values for the proposal card; tolerant of missing or odd fields.
export function proposalView(d, projects = []) {
  const s = v => (typeof v === 'string' ? v.trim() : '');
  const cap = v => v[0].toUpperCase() + v.slice(1);
  const responsibilities = Array.isArray(d.responsibilities) ? d.responsibilities.map(s).filter(Boolean).slice(0, 6) : [];
  const proj = s(d.project);
  return {
    name: s(d.name), displayName: s(d.displayName) || s(d.name), description: s(d.description), persona: s(d.persona), responsibilities,
    engine: `Claude · ${cap(s(d.model) || 'opus')} · ${s(d.effort) || 'medium'}`,
    project: proj ? (projects.find(p => p.id === proj)?.name ?? proj) : 'None',
    timeout: `${Number(d.timeoutMin) > 0 ? Number(d.timeoutMin) : 30} min`,
  };
}
