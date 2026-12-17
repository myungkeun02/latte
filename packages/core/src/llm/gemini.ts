/** Extracts a JSON object/value from plain, fenced, or brace-wrapped model output. */
export function extractStructuredJson(text: string): unknown {
  const document = text.trim();
  try { return JSON.parse(document); } catch { /* the model may wrap the document */ }
  const fenced = /```[^\r\n]*\r?\n([\s\S]*?)\r?\n```/.exec(document);
  if (fenced) return JSON.parse(fenced[1]!);
  const start = document.indexOf('{');
  const end = document.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('no JSON body');
  return JSON.parse(document.slice(start, end + 1));
}
