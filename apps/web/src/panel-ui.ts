export function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

export const panelStyles = `
  :host { display: block; min-width: 0; }
  :host * { box-sizing: border-box; }
  section { border: 1px solid #475569; border-radius: 12px; padding: 20px; min-width: 0; scroll-margin-top: 16px; }
  h2 { font-size: 1.25rem; margin: 0 0 12px; }
  h3 { font-size: 1rem; margin: 0 0 6px; }
  p { line-height: 1.5; }
  form { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; margin: 12px 0 16px; }
  .field { display: flex; flex-direction: column; gap: 4px; flex: 1 1 140px; min-width: 0; }
  label { color: #cbd5e1; font-weight: 600; }
  select, input[type=text], input[type=search] {
    font: inherit; width: 100%; min-width: 0; max-width: 100%; padding: 9px 10px;
    border: 1px solid #64748b; border-radius: 6px; background: #0f172a; color: #e2e8f0;
  }
  input::placeholder { color: #94a3b8; }
  .check { display: flex; align-items: center; gap: 8px; min-height: 40px; cursor: pointer; }
  .check input { width: 18px; height: 18px; margin: 0; accent-color: #93c5fd; }
  button { font: inherit; font-weight: 600; cursor: pointer; border: 1px solid #93c5fd; border-radius: 6px; padding: 9px 14px; color: #111827; background: #93c5fd; }
  button:hover { background: #bfdbfe; border-color: #bfdbfe; }
  button.secondary { background: transparent; color: #93c5fd; }
  button.secondary:hover { background: #1e293b; color: #bfdbfe; }
  a { color: #93c5fd; text-decoration: underline; text-underline-offset: 2px; }
  a:hover { color: #bfdbfe; }
  button:focus-visible, select:focus-visible, input:focus-visible, a:focus-visible, section:focus-visible { outline: 2px solid #f8fafc; outline-offset: 2px; }
  .status { margin: 8px 0; color: #e2e8f0; font-weight: 600; }
  .meta { margin: 4px 0; color: #cbd5e1; font-size: .925rem; overflow-wrap: anywhere; }
  .items { list-style: none; display: grid; gap: 12px; padding: 0; margin: 16px 0 0; }
  .item { border: 1px solid #475569; border-radius: 8px; padding: 12px; min-width: 0; overflow-wrap: anywhere; }
  .notice { margin: 8px 0 12px; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
`;
