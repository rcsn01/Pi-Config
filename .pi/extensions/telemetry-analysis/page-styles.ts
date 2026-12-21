/** Request-log style: a header of totals, a request table on the left, the selected request on the right. */
export const ANALYSIS_PAGE_STYLES = String.raw`
:root {
	color-scheme: dark;
	--bg: #1a1918; --surface: #242321; --border: #383633; --text: #ecebe7; --muted: #9b9994;
	--accent: #e08a68; --good: #5fbf85; --warn: #e0a83a; --bad: #f2786d; --hover: #2c2b28;
	--sel: #3a2d27; --code: #1e1d1b; --user: #7fa8dc; --asst: #e08a68;
}
@media (prefers-color-scheme: light) {
	:root {
		color-scheme: light;
		--bg: #f7f7f5; --surface: #ffffff; --border: #e3e2de; --text: #1f1e1c; --muted: #6b6a66;
		--accent: #c96442; --good: #2f7d4f; --warn: #a86b00; --bad: #b3261e; --hover: #f1f0ec;
		--sel: #f6e7df; --code: #f3f2ee; --user: #3b6ea8; --asst: #c96442;
	}
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 ui-sans-serif, -apple-system, "Segoe UI", sans-serif; }
button, input { font: inherit; }
button:focus-visible, input:focus-visible, summary:focus-visible, tr:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.hidden { display: none !important; }
.app { display: flex; flex-direction: column; height: 100vh; }
header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 12px 16px; border-bottom: 1px solid var(--border); background: var(--surface); }
h1 { font-size: 16px; margin: 0; }
.status { color: var(--muted); font-size: 12px; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--good); margin-right: 6px; vertical-align: middle; }
.dot.stale { background: var(--warn); }
.tabs { display: flex; gap: 4px; flex-wrap: wrap; margin: 0 auto 0 12px; }
.tab { background: transparent; color: var(--muted); border: 1px solid transparent; border-radius: 6px; padding: 4px 10px; font-size: 13px; cursor: pointer; font-variant-numeric: tabular-nums; }
.tab:hover { background: var(--hover); }
.tab.dash-tab-selected { background: var(--sel); color: var(--text); border-color: var(--accent); }
.tiles { display: flex; gap: 18px; flex-wrap: wrap; font-variant-numeric: tabular-nums; }
.tile .label { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
.tile .value { font-size: 16px; font-weight: 600; }
.alert { padding: 8px 16px; color: var(--bad); border-bottom: 1px solid var(--border); }
.split { flex: 1; display: grid; grid-template-columns: minmax(380px, 44%) 1fr; min-height: 0; }
.left { border-right: 1px solid var(--border); display: flex; flex-direction: column; min-height: 0; }
.controls { display: flex; gap: 12px; align-items: center; padding: 8px 12px; color: var(--muted); font-size: 12px; border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.controls #clear { margin-left: auto; }
.notice { padding: 6px 12px; color: var(--warn); font-size: 12px; border-bottom: 1px solid var(--border); }
.list { overflow: auto; flex: 1; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; font-size: 12.5px; }
th, td { padding: 6px 8px; text-align: right; white-space: nowrap; border-bottom: 1px solid var(--border); }
th { position: sticky; top: 0; background: var(--bg); color: var(--muted); font-weight: 500; font-size: 11px; z-index: 1; }
th.l, td.l { text-align: left; }
tbody tr { cursor: pointer; }
tbody tr:hover { background: var(--hover); }
tbody tr.selected { background: var(--sel); }
/* Set on the row, not its cells, so the hit rate keeps its own color. */
tbody tr.sub { color: var(--muted); }
tbody tr.err { color: var(--bad); }
tbody tr.fresh { animation: flash 1.2s ease-out; }
@keyframes flash { from { background: color-mix(in srgb, var(--accent) 25%, transparent); } }
.hit-hi { color: var(--good); } .hit-mid { color: var(--warn); } .hit-lo { color: var(--bad); }
.empty { padding: 28px; text-align: center; color: var(--muted); }
.right { overflow: auto; padding: 16px 20px 40px; min-width: 0; }
.right h2 { font-size: 15px; margin: 0 0 4px; }
.meta { color: var(--muted); font-size: 12px; margin-bottom: 12px; font-variant-numeric: tabular-nums; }
.kv { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px; margin-bottom: 16px; }
.kv > div { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; }
.kv .k { color: var(--muted); font-size: 11px; } .kv .v { font-weight: 600; font-variant-numeric: tabular-nums; }
.section { margin: 18px 0 8px; font-size: 12px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); }
.note { color: var(--muted); font-size: 12px; font-style: italic; margin: 6px 0; }
.note.bad { color: var(--bad); font-style: normal; }
.placeholder { color: var(--muted); padding: 40px 0; text-align: center; }
.msg { border: 1px solid var(--border); border-radius: 8px; background: var(--surface); margin-bottom: 6px; overflow: hidden; }
.msg > summary.role { display: flex; align-items: center; gap: 8px; min-width: 0; cursor: pointer; padding: 5px 10px; list-style: none; }
.msg > summary.role::-webkit-details-marker { display: none; }
.msg > summary.role::before { content: '▸'; color: var(--muted); font-size: 10px; }
.msg[open] > summary.role::before { content: '▾'; }
.msg[open] > summary.role { border-bottom: 1px solid var(--border); }
.msg .rname { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; flex: none; color: var(--muted); }
.msg.user .rname { color: var(--user); } .msg.assistant .rname { color: var(--asst); }
.msg .mpreview { color: var(--muted); font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
.msg[open] .mpreview { visibility: hidden; }
.msg.old { opacity: .72; }
.block { padding: 8px 10px; border-top: 1px dashed var(--border); }
.block:first-of-type { border-top: 0; }
.btype { font-size: 11px; color: var(--muted); margin-bottom: 4px; }
.btype b { color: var(--text); font-weight: 600; }
.btype .errtag { color: var(--bad); font-weight: 600; }
.btype .cachetag { color: var(--good); font-weight: 600; }
pre { margin: 0; white-space: pre-wrap; word-break: break-word; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--code); border-radius: 6px; padding: 8px; max-height: 420px; overflow: auto; }
pre.prose { font-family: inherit; font-size: 13px; background: transparent; padding: 0; max-height: none; }
.tagged { display: flex; flex-direction: column; gap: 6px; }
.chips { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
.chip { font-size: 10.5px; font-weight: 600; padding: 1px 7px; border-radius: 10px; border: 1px solid currentColor; white-space: nowrap; color: var(--accent); }
.chip.mini { font-size: 9.5px; padding: 0 5px; flex: none; }
pre.own { border-left: 3px solid var(--user); padding-left: 8px; }
details.reminder { border: 1px solid var(--border); border-left: 3px solid var(--accent); border-radius: 6px; background: var(--bg); }
details.reminder > summary { cursor: pointer; padding: 4px 8px; display: flex; gap: 8px; align-items: center; min-width: 0; list-style: none; }
details.reminder > summary::-webkit-details-marker { display: none; }
details.reminder > summary::before { content: '▸'; color: var(--muted); font-size: 10px; }
details.reminder[open] > summary::before { content: '▾'; }
details.reminder .preview { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
details.reminder > pre { margin: 0 8px 8px; }
details > summary { cursor: pointer; color: var(--muted); font-size: 12px; }
details.part { border: 1px solid var(--border); border-radius: 8px; background: var(--surface); margin-bottom: 8px; }
details.part > summary { padding: 8px 10px; color: var(--text); font-weight: 600; font-size: 13px; }
details.part .psize { color: var(--muted); font-weight: 400; }
details.part .pbody { border-top: 1px solid var(--border); }
details.part .pbody > pre { margin: 8px 10px; }
.controls-inline { display: flex; gap: 8px; margin-bottom: 10px; position: sticky; top: -16px; padding: 6px 0; background: var(--bg); z-index: 1; }
.jump { background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 3px 10px; font-size: 12px; cursor: pointer; }
.jump:hover { background: var(--hover); }
.newmark { margin: 16px 0 10px; padding: 4px 10px; border-left: 3px solid var(--accent); color: var(--accent); font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; scroll-margin-top: 40px; }
@media (max-width: 860px) {
	.app { height: auto; }
	.split { grid-template-columns: 1fr; }
	.left { border-right: 0; border-bottom: 1px solid var(--border); max-height: 50vh; }
}
`;
