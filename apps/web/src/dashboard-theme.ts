// Shared visual language, inherited through Angular's emulated component styles.
export const dashboardTheme = `
  :host {
    display: block;
    font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    font-size: 15px;
    line-height: 1.5;
    color: var(--text);
  }
  .workspace {
    color-scheme: dark;
    --canvas: #0c0e14; --sidebar: #10131b; --panel: #151923; --raised: #1b2030;
    --field: #10141d; --line: #313749; --control-border: #6a748d; --text: #f0f3fa;
    --muted: #b0b9cc; --subtle: #a1aabe; --accent: #c3b5ff; --accent-hover: #d7cdff;
    --accent-ink: #1c1436; --accent-soft: #28233d; --focus: #e0d7ff;
    --success: #8be2bd; --success-bg: #17362c; --warning: #ffda93; --warning-bg: #3a2b17;
    --radius: 12px; --radius-sm: 8px; --shadow: 0 10px 24px #00000020;
    min-height: 100dvh;
    color: var(--text); background: var(--canvas);
    display: grid; grid-template-columns: 232px minmax(0, 1fr);
    overflow-wrap: anywhere;
  }
  .workspace.light {
    color-scheme: light;
    --canvas: #f4f5f9; --sidebar: #fafbfe; --panel: #ffffff; --raised: #f0f1f7;
    --field: #ffffff; --line: #d9deea; --control-border: #727c91; --text: #182038;
    --muted: #4a556d; --subtle: #535e74; --accent: #563bbd; --accent-hover: #42299f;
    --accent-ink: #ffffff; --accent-soft: #ede8fd; --focus: #5132c3;
    --success: #126347; --success-bg: #e3f7ed; --warning: #80520c; --warning-bg: #fff1d2;
    --shadow: 0 10px 24px #24304a0d;
  }
  .workspace, .workspace * { box-sizing: border-box; }
  .skip { position: absolute; z-index: 20; left: 12px; top: 12px; padding: 10px 16px; background: var(--accent); color: var(--accent-ink); border-radius: var(--radius-sm); transform: translateY(-160%); }
  .skip:focus { transform: none; }
  .sidebar { background: var(--sidebar); border-right: 1px solid var(--line); padding: 24px 16px; position: sticky; top: 0; align-self: start; min-width: 0; height: 100dvh; display: flex; flex-direction: column; gap: 30px; overflow-y: auto; }
  .brand { display: flex; gap: 10px; align-items: center; padding: 0 6px; min-width: 0; }
  .brand-mark { width: 38px; height: 38px; flex: 0 0 38px; border-radius: 11px; display: grid; place-items: center; color: var(--accent-ink); background: var(--accent); }
  .brand-mark svg { width: 23px; height: 23px; }
  .brand strong { display: block; font-size: .99rem; font-weight: 720; letter-spacing: -.025em; }
  .brand span { display: block; color: var(--subtle); font-size: .72rem; }
  .nav-label { margin: 0 9px 10px; color: var(--subtle); font-size: .7rem; font-weight: 700; letter-spacing: .11em; text-transform: uppercase; }
  nav { display: grid; gap: 5px; }
  nav a { display: flex; align-items: center; gap: 11px; min-width: 0; color: var(--muted); padding: 11px 10px; min-height: 44px; border-radius: var(--radius-sm); text-decoration: none; font-size: .9rem; font-weight: 560; }
  nav a svg { width: 18px; height: 18px; flex: 0 0 18px; }
  nav a:hover { background: var(--raised); color: var(--text); }
  nav a[aria-current="location"] { color: var(--accent); background: var(--accent-soft); box-shadow: inset 3px 0 var(--accent); font-weight: 700; }
  .planned { margin: 10px 6px 0; color: var(--subtle); font-size: .79rem; padding: 10px 4px; border-top: 1px solid var(--line); }
  .planned b { display: block; color: var(--muted); font-weight: 600; }
  .sidebar-note { margin-top: auto; padding: 12px; border: 1px solid var(--line); border-radius: var(--radius-sm); color: var(--subtle); font-size: .77rem; }
  .sidebar-note strong { display: block; color: var(--text); margin-bottom: 4px; font-size: .84rem; }
  main { min-width: 0; }
  .topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 17px clamp(16px, 3vw, 40px); border-bottom: 1px solid var(--line); background: var(--sidebar); }
  .breadcrumb { color: var(--muted); font-size: .86rem; margin: 0; }
  .breadcrumb strong { color: var(--text); font-weight: 600; }
  .top-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
  .api-status { color: var(--muted); display: inline-flex; align-items: center; gap: 8px; font-size: .8rem; font-weight: 600; border: 1px solid var(--line); background: var(--panel); padding: 8px 11px; border-radius: 999px; margin: 0; }
  .api-status .dot { width: 8px; height: 8px; background: var(--warning); border-radius: 50%; flex: 0 0 8px; }
  .api-status.connected { color: var(--success); background: var(--success-bg); }
  .api-status.connected .dot { background: var(--success); }
  .theme-toggle { display: inline-flex; gap: 7px; align-items: center; background: var(--panel); color: var(--text); border: 1px solid var(--control-border); padding: 9px 11px; font: inherit; font-size: .8rem; border-radius: var(--radius-sm); cursor: pointer; min-height: 40px; }
  .theme-toggle svg { width: 16px; height: 16px; }
  .theme-toggle:hover { background: var(--raised); }
  .content { width: min(100%, 1440px); margin: 0 auto; padding: 32px clamp(16px, 3vw, 40px) 25px; }
  .hero { display: flex; justify-content: space-between; align-items: flex-start; gap: 24px; flex-wrap: wrap; margin-bottom: 28px; }
  .eyebrow { margin: 0 0 7px; color: var(--accent); font-size: .71rem; font-weight: 730; letter-spacing: .12em; text-transform: uppercase; }
  h1 { margin: 0; font-size: clamp(1.9rem, 3vw, 2.85rem); line-height: 1.1; letter-spacing: -.045em; font-weight: 730; }
  .hero .intro { color: var(--muted); margin: 9px 0 0; max-width: 64ch; font-size: .97rem; }
  .overview { scroll-margin-top: 18px; margin-bottom: 25px; }
  .overview-heading { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 5px 16px; align-items: baseline; margin-bottom: 12px; }
  .overview h2 { font-size: 1.09rem; letter-spacing: -.02em; margin: 0; }
  .overview-heading p { margin: 0; color: var(--subtle); font-size: .79rem; }
  .stats { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 12px; }
  .stat { display: block; background: var(--panel); color: var(--text); border: 1px solid var(--line); box-shadow: var(--shadow); border-radius: var(--radius); padding: 16px; min-width: 0; text-decoration: none; }
  .stat:hover { border-color: var(--control-border); }
  .stat-top { display: flex; justify-content: space-between; gap: 8px; align-items: center; color: var(--muted); font-size: .82rem; font-weight: 600; }
  .stat-icon { width: 34px; height: 34px; display: grid; place-items: center; border-radius: 9px; color: var(--accent); background: var(--accent-soft); flex: 0 0 34px; }
  .stat-icon svg { width: 19px; height: 19px; }
  .stat-value { display: block; font-size: 2rem; font-weight: 700; letter-spacing: -.045em; margin: 7px 0 0; line-height: 1.2; }
  .stat-note { display: block; color: var(--muted); font-size: .76rem; margin-top: 5px; }
  .profile-workspace { display:grid; grid-template-columns:minmax(0,1fr); gap:18px; align-items:start; }
  .profile-workspace > * { min-width:0; }
  .profile-overview { display:flex; flex-wrap:wrap; gap:12px; align-items:center; justify-content:space-between; grid-column:1/-1; background:var(--panel); border:1px solid var(--line); padding:clamp(16px,2vw,24px); border-radius:var(--radius); }
  .profile-overview h2,.profile-empty h2 { margin:4px 0; font-size:1.2rem; }
  .profile-overview .meta,.profile-empty .meta { color:var(--muted); font-size:.85rem; margin:4px 0; overflow-wrap:anywhere; }
  .profile-overview-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
  .profile-badge { border:1px solid var(--line); background:var(--raised); border-radius:999px; padding:7px 10px; font-size:.8rem; color:var(--text); overflow-wrap:anywhere; }
  .profile-empty { border:1px solid var(--line); background:var(--panel); padding:clamp(16px,2vw,24px); border-radius:var(--radius); }
  @media(min-width:1240px) { .profile-workspace { grid-template-columns:minmax(0,0.9fr) minmax(0,1.1fr); } .profile-workspace > app-job-intelligence { grid-column:auto; } }
  .agent-section { border:1px solid var(--line); background:var(--panel); border-radius:var(--radius); padding:clamp(16px,2vw,24px); min-width:0; }
  .agent-section h1 { font-size:clamp(1.45rem,2.4vw,2.15rem); line-height:1.15; margin:0 0 10px; }
  .configuration, .access { border: 1px solid var(--line); background: var(--panel); border-radius: var(--radius); padding: 16px; margin: 0 0 20px; }
  .configuration h2, .access h2 { font-size: 1.08rem; margin: 0 0 8px; }
  .configuration p { margin: 4px 0; color: var(--muted); }
  .access a { color: var(--accent); text-underline-offset: 3px; }
  .access button { background: var(--accent); color: var(--accent-ink); border: 1px solid var(--accent); border-radius: var(--radius-sm); padding: 10px 14px; cursor: pointer; font: inherit; font-weight: 650; }
  .modules { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; align-items: start; }
  .modules > * { min-width: 0; }
  footer { margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--line); font-size: .78rem; color: var(--subtle); }
  a:focus-visible, button:focus-visible, main:focus-visible, section:focus-visible { outline: 2px solid var(--focus); outline-offset: 3px; }
  @media (min-width: 1240px) { .modules { grid-template-columns: minmax(0,1fr) minmax(0,1fr); } app-job-intelligence { grid-column: 1/-1; } }
  @media (max-width: 1000px) { .workspace { grid-template-columns: 205px minmax(0,1fr); } .sidebar { padding-inline: 12px; } .stats { gap: 9px; } .stat { padding: 12px; } }
  @media (max-width: 760px) {
    .workspace { grid-template-columns: minmax(0,1fr); }
    .sidebar { position: static; height: auto; padding: 14px 16px; gap: 14px; overflow: visible; border-right: 0; border-bottom: 1px solid var(--line); }
    .brand { padding: 0; }
    .nav-label, .sidebar-note, .planned { display: none; }
    nav { grid-template-columns: repeat(2,minmax(0,1fr)); gap: 5px; }
    nav a { padding: 8px; font-size: .84rem; min-height: 40px; gap: 7px; }
    nav a svg { width: 16px; height: 16px; flex-basis: 16px; }
    .topbar { padding: 13px 16px; }
    .content { padding-top: 25px; }
    .stats { grid-template-columns: minmax(0,1fr); }
    .stat { padding: 14px; }
    .hero { margin-bottom: 22px; }
  }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { scroll-behavior: auto !important; } }
`;
