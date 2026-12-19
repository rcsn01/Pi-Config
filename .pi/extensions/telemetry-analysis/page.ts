import { DASHBOARD_CLIENT_HELPERS } from "../_shared/dashboard-client.ts";
import { DASHBOARD_REQUEST_LIFECYCLE_CLIENT } from "../_shared/dashboard-request-lifecycle.ts";
import { ANALYSIS_PAGE_CLIENT } from "./page-client.ts";
import { ANALYSIS_PAGE_STYLES } from "./page-styles.ts";

export const ANALYSIS_PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>Pi requests</title>
	<style>${ANALYSIS_PAGE_STYLES}</style>
</head>
<body>
	<div class="app">
		<header>
			<div>
				<h1>Pi requests</h1>
				<div class="status" role="status" aria-live="polite"><span id="dot" class="dot stale"></span><span id="status">Connecting…</span></div>
			</div>
			<div class="tiles" aria-label="Session totals">
				<div class="tile"><div class="label">Requests</div><div class="value" id="t-count">0</div></div>
				<div class="tile"><div class="label">Input</div><div class="value" id="t-in">0</div></div>
				<div class="tile"><div class="label">Cache read</div><div class="value" id="t-cr">0</div></div>
				<div class="tile"><div class="label">Cache write</div><div class="value" id="t-cw">0</div></div>
				<div class="tile"><div class="label">Output</div><div class="value" id="t-out">0</div></div>
				<div class="tile"><div class="label">Hit rate</div><div class="value" id="t-hit">–</div></div>
				<div class="tile"><div class="label">Cost</div><div class="value" id="t-cost">–</div></div>
			</div>
		</header>
		<div id="error" class="alert hidden" role="alert"></div>
		<div class="split">
			<section class="left" aria-label="Captured requests">
				<div class="controls">
					<label>Show <select id="filter">
						<option value="all">all</option>
						<option value="main">main agent</option>
						<option value="subagent">subagents</option>
						<option value="advisor">advisor</option>
						<option value="guardian">guardian</option>
						<option value="compaction">compaction</option>
					</select></label>
					<label><input type="checkbox" id="follow" checked> follow latest</label>
					<span id="shown"></span>
					<button id="clear" class="jump" type="button">Clear</button>
				</div>
				<div id="notice" class="notice hidden"></div>
				<div class="list">
					<table>
						<thead><tr>
							<th class="l">#</th><th class="l">Time</th><th class="l">Who</th><th class="l">Model</th>
							<th>In</th><th>C.read</th><th>C.write</th><th>Out</th><th>Hit</th><th>Secs</th><th class="l">Stop</th>
						</tr></thead>
						<tbody id="rows"></tbody>
					</table>
					<div id="empty" class="empty">No requests yet. Send a prompt in pi.</div>
				</div>
			</section>
			<section class="right" id="detail" aria-live="polite">
				<div class="placeholder">Select a request to see what it sent and what came back.</div>
			</section>
		</div>
	</div>
	<script>${DASHBOARD_REQUEST_LIFECYCLE_CLIENT}${DASHBOARD_CLIENT_HELPERS}${ANALYSIS_PAGE_CLIENT}</script>
</body>
</html>`;
