export function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

export type SummaryMetric = { count: number | null; note: string };
export const panelStyles = `
  :host { display: block; min-width: 0; }
  :host * { box-sizing: border-box; }
  section { border: 1px solid var(--line); background: var(--panel); box-shadow: var(--shadow);
    border-radius: var(--radius); padding: clamp(16px, 2vw, 22px); min-width: 0; scroll-margin-top: 16px; }
  h2 { font-size: 1.22rem; letter-spacing: -.025em; font-weight: 720; margin: 0 0 5px; }
  h3 { font-size: .99rem; font-weight: 650; margin: 0 0 6px; line-height: 1.4; }
  p { line-height: 1.5; }
  .module-description { margin: 0 0 16px; color: var(--muted); font-size: .84rem; }
  form { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; margin: 16px 0; padding: 14px;
    background: var(--raised); border: 1px solid var(--line); border-radius: var(--radius-sm); }
  .field { display: flex; flex-direction: column; gap: 6px; flex: 1 1 140px; min-width: 0; }
  label { color: var(--muted); font-weight: 650; font-size: .82rem; }
  select, input[type=text], input[type=search] {
    font: inherit; font-size: .87rem; width: 100%; min-width: 0; max-width: 100%; min-height: 42px; padding: 9px 10px;
    border: 1px solid var(--control-border); border-radius: var(--radius-sm); background: var(--field); color: var(--text);
  }
  select option { background: var(--field); color: var(--text); }
  input::placeholder { color: var(--subtle); }
  .check { display: flex; align-items: center; gap: 8px; min-height: 42px; cursor: pointer; }
  .check input { width: 18px; height: 18px; margin: 0; accent-color: var(--accent); }
  button { font: inherit; font-size: .86rem; font-weight: 650; min-height: 42px; cursor: pointer; border: 1px solid var(--accent);
    border-radius: var(--radius-sm); padding: 9px 13px; color: var(--accent-ink); background: var(--accent); }
  button:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
  button.secondary { background: var(--panel); color: var(--accent); border-color: var(--control-border); }
  button.secondary:hover { background: var(--accent-soft); color: var(--accent); }
  a { color: var(--accent); text-decoration: underline; text-underline-offset: 3px; }
  a:hover { color: var(--accent-hover); }
  button:focus-visible, select:focus-visible, input:focus-visible, a:focus-visible, section:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .status { display: inline-block; margin: 5px 0 13px; color: var(--text); background: var(--raised); border: 1px solid var(--line);
    padding: 5px 10px; border-radius: 999px; font-size: .8rem; font-weight: 650; max-width: 100%; }
  .meta { margin: 4px 0; color: var(--muted); font-size: .84rem; overflow-wrap: anywhere; }
  .items, .job-list { list-style: none; display: grid; gap: 10px; padding: 0; margin: 12px 0 0; }
  .item, .job { border: 1px solid var(--line); background: var(--field); border-radius: var(--radius-sm); padding: 14px; min-width: 0; overflow-wrap: anywhere; }
  .item:hover, .job:hover { border-color: var(--control-border); }
  .notice { margin: 8px 0 12px; }
  .actions, .state-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .state-actions p { margin: 0; }
  @media (max-width: 480px) { form { padding: 11px; } .field { flex-basis: 100%; } .items, .job-list { gap: 8px; } }
`;
