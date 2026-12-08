// Quote-aware split on && || ; | with no wrapper unwrapping: port of the split_segments helper that the python blocks of
// gitleaks-precommit.sh and saas-main-push-guard.sh share (distinct from lib/segment-split.mjs buildSegments).
export function splitSegments(text) {
  const segments = [];
  let cur = '';
  let inSingle = false, inDouble = false;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (inSingle) { cur += c; if (c === "'") inSingle = false; i++; continue; }
    if (inDouble) {
      if (c === '\\' && i + 1 < text.length && '\\"$`'.includes(text[i + 1])) { cur += c + text[i + 1]; i += 2; continue; }
      cur += c;
      if (c === '"') inDouble = false;
      i++;
      continue;
    }
    if (c === "'") { inSingle = true; cur += c; i++; continue; }
    if (c === '"') { inDouble = true; cur += c; i++; continue; }
    if (c === '\\' && i + 1 < text.length) { cur += c + text[i + 1]; i += 2; continue; }
    const two = text.slice(i, i + 2);
    if (two === '&&' || two === '||') { segments.push(cur); cur = ''; i += 2; continue; }
    if (c === ';' || c === '|') { segments.push(cur); cur = ''; i++; continue; }
    cur += c;
    i++;
  }
  segments.push(cur);
  return segments.map((s) => s.trim()).filter(Boolean);
}
