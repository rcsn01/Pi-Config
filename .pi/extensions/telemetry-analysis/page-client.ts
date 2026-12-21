/**
 * Browser script for the analysis page. It polls `/api/summary` for the
 * records changed since the last poll (and not at all while the tab is
 * hidden), renders the request table, and loads one record's detail when it
 * is selected. Captured content is only ever inserted with textContent.
 */
export const ANALYSIS_PAGE_CLIENT = String.raw`
'use strict';

const requests = createDashboardRequestLifecycle();
const POLL_MS = 1500;
const STALE_MS = 10000;
const fmtNumber = new Intl.NumberFormat();
const records = new Map();
let epoch = null;
let version = 0;
let activatedAt = null;
let lastPollAt = 0;
let polling = false;
let selected = null;
let rendered = { sequence: null, version: null };
let firstRender = true;
const seen = new Set();

const $ = (id) => document.getElementById(id);
const follow = $('follow');
const el = dashElement;
const fmt = (value) => fmtNumber.format(value || 0);

function json(value) {
	try {
		const text = JSON.stringify(value, null, 2);
		return text === undefined ? String(value) : text;
	} catch {
		return String(value);
	}
}
function chars(n) { return n >= 1000 ? (n / 1000).toFixed(1) + 'k chars' : n + ' chars'; }
function kilobytes(n) { return n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : (n / 1024).toFixed(1) + ' KB'; }
function short(model) { return String(model).replace(/^claude-/, '').replace(/-\d{8}$/, ''); }
function time(ms) { return new Date(ms).toLocaleTimeString(); }
function hit(usage) {
	if (!usage) return null;
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	return prompt ? usage.cacheRead / prompt : 0;
}
function hitClass(value) { return value >= 0.8 ? 'hit-hi' : value >= 0.4 ? 'hit-mid' : 'hit-lo'; }
function channelOf(record) { return record.source?.channel || 'main'; }
function who(record) { return channelOf(record) === 'main' ? 'main' : (record.source?.displayLabel || channelOf(record)); }
function seconds(record) { return record.completedAt ? ((record.completedAt - record.requestedAt) / 1000).toFixed(1) : '…'; }
function stopOf(record) {
	if (record.state === 'pending') return 'pending';
	return record.stopReason || (record.status >= 400 ? 'HTTP ' + record.status : 'done');
}
function isError(record) { return record.stopReason === 'error' || record.status >= 400; }

// ---- polling ----

function summaryPath() {
	return epoch === null ? '/api/summary' : '/api/summary?since=' + version + '&epoch=' + epoch;
}

function poll() {
	if (polling || document.hidden) return;
	polling = true;
	requests.read('summary', summaryPath(), {
		success(data) {
			polling = false;
			lastPollAt = Date.now();
			$('error').classList.add('hidden');
			if (data.complete) records.clear();
			for (const record of data.records) records.set(record.sequence, record);
			for (const sequence of records.keys()) {
				if (data.oldestSequence === undefined || sequence < data.oldestSequence) records.delete(sequence);
			}
			epoch = data.epoch;
			version = data.version;
			activatedAt = data.activatedAt ?? null;
			$('notice').classList.toggle('hidden', !data.diagnostic);
			$('notice').textContent = data.diagnostic || '';
			render();
		},
		failure(caught) {
			polling = false;
			$('error').classList.remove('hidden');
			$('error').textContent = caught.message;
			updateStatus();
		},
	});
}

function updateStatus() {
	const age = lastPollAt ? Math.round((Date.now() - lastPollAt) / 1000) : null;
	$('status').textContent = !lastPollAt
		? 'Connecting…'
		: !activatedAt
			? 'Capture is not active.'
			: 'live · capturing since ' + time(activatedAt) + ' · updated ' + (age < 2 ? 'just now' : age + 's ago');
	$('dot').className = 'dot' + (lastPollAt && activatedAt && Date.now() - lastPollAt < STALE_MS ? '' : ' stale');
}

// ---- source tabs ----

let activeSource = 'all';
function inSource(record, source) { return source === 'all' || channelOf(record) === source; }

const sourceTabs = dashCreateTablist({
	host: $('sources'),
	tabs: [
		{ key: 'all', label: 'All' },
		{ key: 'main', label: 'Main' },
		{ key: 'subagent', label: 'Subagents' },
		{ key: 'advisor', label: 'Advisor' },
		{ key: 'guardian', label: 'Guardian' },
		{ key: 'compaction', label: 'Compaction' },
	],
	initialKey: activeSource,
	buttonClass: 'tab',
	ariaLabel: 'Request sources',
	controls: 'panel',
	countOf: (source) => ' (' + Array.from(records.values()).filter((record) => inSource(record, source)).length + ')',
	onActivate(tab, { focused }) {
		activeSource = tab.key;
		$('panel').setAttribute('aria-labelledby', 'tab-' + tab.key);
		render();
		if (focused) sourceTabs.focus();
	},
});

// ---- table ----

function visible() {
	return Array.from(records.values())
		.filter((record) => inSource(record, activeSource))
		.sort((a, b) => b.sequence - a.sequence);
}

function render() {
	const all = Array.from(records.values());
	const totals = all.reduce((sum, record) => {
		const usage = record.usage;
		if (!usage) return sum;
		sum.input += usage.input; sum.cacheRead += usage.cacheRead; sum.cacheWrite += usage.cacheWrite;
		sum.output += usage.output; sum.cost += usage.cost?.total || 0;
		return sum;
	}, { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 });
	$('t-count').textContent = fmt(all.length);
	$('t-in').textContent = fmt(totals.input);
	$('t-cr').textContent = fmt(totals.cacheRead);
	$('t-cw').textContent = fmt(totals.cacheWrite);
	$('t-out').textContent = fmt(totals.output);
	const totalHit = hit(totals);
	const hasUsage = all.some((record) => record.usage);
	$('t-hit').textContent = hasUsage ? Math.round(totalHit * 100) + '%' : '–';
	$('t-hit').className = 'value' + (hasUsage ? ' ' + hitClass(totalHit) : '');
	$('t-cost').textContent = hasUsage ? dashFormatCost(totals.cost, 4) : '–';
	updateStatus();
	sourceTabs.update();

	const shown = visible();
	if (follow.checked && shown.length) selected = shown[0].sequence;
	if (!shown.some((record) => record.sequence === selected)) selected = null;
	$('shown').textContent = shown.length + ' shown';
	$('empty').style.display = shown.length ? 'none' : 'block';
	$('empty').textContent = all.length ? 'No requests from this source.' : 'No requests yet. Send a prompt in pi.';

	const fragment = document.createDocumentFragment();
	for (const record of shown) {
		const row = el('tr', [
			channelOf(record) !== 'main' ? 'sub' : '',
			isError(record) ? 'err' : '',
			record.sequence === selected ? 'selected' : '',
			!seen.has(record.sequence) && !firstRender ? 'fresh' : '',
		].filter(Boolean).join(' '));
		seen.add(record.sequence);
		row.dataset.sequence = String(record.sequence);
		row.tabIndex = 0;
		const usage = record.usage;
		const recordHit = hit(usage);
		const cells = [
			[record.sequence, 'l'], [time(record.requestedAt), 'l'], [who(record), 'l'], [short(record.model), 'l'],
			[usage ? fmt(usage.input) : '…'], [usage ? fmt(usage.cacheRead) : '…'], [usage ? fmt(usage.cacheWrite) : '…'],
			[usage ? fmt(usage.output) : '…'],
			[recordHit === null ? '…' : Math.round(recordHit * 100) + '%', recordHit === null ? '' : hitClass(recordHit)],
			[seconds(record)], [stopOf(record) + (record.correlation === 'ambiguous' ? ' ?' : ''), 'l'],
		];
		for (const [value, className] of cells) row.append(el('td', className || '', String(value)));
		const choose = () => {
			follow.checked = false;
			selected = record.sequence;
			render();
		};
		row.addEventListener('click', choose);
		row.addEventListener('keydown', (event) => {
			if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(); }
		});
		fragment.append(row);
	}
	$('rows').replaceChildren(fragment);
	firstRender = false;
	syncDetail();
}

// ---- detail ----

function syncDetail() {
	const record = selected === null ? null : records.get(selected);
	if (!record) {
		requests.cancel('detail');
		rendered = { sequence: null, version: null };
		$('detail').replaceChildren(el('div', 'placeholder', 'Select a request to see what it sent and what came back.'));
		return;
	}
	if (rendered.sequence === record.sequence && rendered.version === record.version) return;
	const sameRecord = rendered.sequence === record.sequence;
	rendered = { sequence: record.sequence, version: record.version };
	if (!sameRecord) $('detail').replaceChildren(el('div', 'placeholder', 'Loading request #' + record.sequence + '…'));
	requests.read('detail', '/api/records/' + record.sequence, {
		success(detail) {
			if (rendered.sequence !== detail.sequence) return;
			showDetail(detail, sameRecord);
		},
		failure(caught) {
			rendered = { sequence: null, version: null };
			$('detail').replaceChildren(el('div', 'note bad', caught.message));
		},
	});
}

function pointerValue(root, pointer) {
	if (!pointer) return root;
	return pointer.slice(1).split('/').reduce(
		(value, part) => value?.[part.replaceAll('~1', '/').replaceAll('~0', '~')],
		root,
	);
}

function argsText(value) {
	if (typeof value === 'string') {
		try { return json(JSON.parse(value)); } catch { return value; }
	}
	return json(value ?? {});
}

function textOf(value) {
	if (typeof value === 'string') return value;
	if (Array.isArray(value)) {
		return value.map((part) => typeof part === 'string'
			? part
			: typeof part?.text === 'string' ? part.text : '[' + (part?.type || 'part') + ']').join('\n');
	}
	return value == null ? '' : json(value);
}

function blockOf(part) {
	if (typeof part === 'string') return { type: 'text', text: part };
	if (!part || typeof part !== 'object') return { type: 'value', text: json(part) };
	const type = String(part.type || '');
	if (type === 'text' || type === 'input_text' || type === 'output_text') return { type: 'text', text: String(part.text ?? ''), cache: part.cache_control };
	if (type === 'thinking') return { type: 'thinking', text: String(part.thinking ?? part.text ?? '') };
	if (type === 'redacted_thinking') return { type: 'thinking', text: '[redacted thinking]' };
	if (type === 'reasoning') return { type: 'thinking', text: textOf(part.summary ?? part.content ?? '') };
	if (type === 'tool_use' || type === 'server_tool_use' || type === 'toolCall' || type === 'function_call' || type === 'custom_tool_call') {
		return { type: 'tool_use', name: String(part.name ?? ''), text: argsText(part.input ?? part.arguments) };
	}
	if (type === 'tool_result' || type === 'function_call_output') {
		return { type: 'tool_result', text: textOf(part.content ?? part.output ?? ''), isError: part.is_error === true };
	}
	if (type.includes('image') || type === 'document' || type.includes('file')) return { type, text: '[' + type + ']' };
	return { type: type || 'value', text: json(part) };
}

function blocksOf(content) {
	if (content == null) return [];
	if (typeof content === 'string') return [{ type: 'text', text: content }];
	if (!Array.isArray(content)) return [{ type: 'value', text: json(content) }];
	return content.map(blockOf);
}

/** One provider conversation item as a role and its blocks, for Anthropic, OpenAI, and Pi shapes. */
function messageOf(item, fallbackRole) {
	if (typeof item === 'string') return { role: fallbackRole || 'user', blocks: [{ type: 'text', text: item }] };
	if (!item || typeof item !== 'object') return { role: fallbackRole || 'item', blocks: [{ type: 'value', text: json(item) }] };
	const type = String(item.type || '');
	if (!item.role && type) {
		if (type.endsWith('_output')) return { role: 'tool', blocks: [{ type: 'tool_result', text: textOf(item.output) }] };
		if (type.includes('call') || type === 'reasoning') return { role: 'assistant', blocks: [blockOf(item)] };
	}
	if (item.role === 'tool' || item.role === 'toolResult') {
		return { role: 'tool', blocks: [{ type: 'tool_result', name: item.toolName || item.name || '', text: textOf(item.content), isError: item.isError === true }] };
	}
	const blocks = blocksOf(item.content);
	if (Array.isArray(item.tool_calls)) {
		for (const call of item.tool_calls) {
			blocks.push({ type: 'tool_use', name: String(call.function?.name ?? call.name ?? ''), text: argsText(call.function?.arguments ?? call.arguments) });
		}
	}
	return { role: String(item.role || fallbackRole || type || 'item'), blocks };
}

// Markup an extension or harness wraps around injected text, such as <system-reminder>.
// Hyphenated tag names only, so ordinary HTML in a message is left alone.
const TAG = /<([a-z]+(?:-[a-z]+)+)>([\s\S]*?)<\/\1>/g;
function segments(text) {
	const out = [];
	let last = 0;
	for (const match of text.matchAll(TAG)) {
		if (match.index > last) out.push({ text: text.slice(last, match.index) });
		out.push({ tag: match[1], body: match[2].trim() });
		last = match.index + match[0].length;
	}
	if (last < text.length) out.push({ text: text.slice(last) });
	return out;
}
function tagLabel(tag) { return tag.replaceAll('-', ' '); }
// A non-global copy for testing: test() on the global TAG would move the lastIndex that matchAll copies.
const HAS_TAG = new RegExp(TAG.source);
function hasTags(text) { return HAS_TAG.test(text || ''); }
function tagsIn(blocks) {
	const tags = [];
	for (const block of blocks) {
		if ((block.type !== 'text' && block.type !== 'tool_result') || !hasTags(block.text)) continue;
		for (const segment of segments(block.text)) if (segment.tag && !tags.includes(segment.tag)) tags.push(segment.tag);
	}
	return tags;
}

function taggedText(text, isProse) {
	const box = el('div', 'tagged');
	const parts = segments(text);
	const chips = el('div', 'chips');
	for (const tag of tagsIn([{ type: 'text', text }])) {
		const count = parts.filter((part) => part.tag === tag).length;
		chips.append(el('span', 'chip', tagLabel(tag) + (count > 1 ? ' ×' + count : '')));
	}
	box.append(chips);
	for (const part of parts) {
		if (!part.tag) {
			if (part.text.trim()) box.append(el('pre', isProse ? 'prose own' : 'own', part.text.trim()));
			continue;
		}
		const card = el('details', 'reminder');
		const summary = el('summary');
		summary.append(el('span', 'chip', tagLabel(part.tag)), el('span', 'preview', part.body.replace(/\s+/g, ' ').slice(0, 110)));
		card.append(summary, el('pre', '', part.body));
		box.append(card);
	}
	return box;
}

function blockNode(block) {
	const wrap = el('div', 'block');
	const head = el('div', 'btype');
	head.append(el('span', '', block.type.replaceAll('_', ' ')));
	if (block.name) head.append(document.createTextNode(' · '), el('b', '', block.name));
	if (block.isError) head.append(document.createTextNode(' · '), el('span', 'errtag', 'error'));
	if (block.cache) head.append(document.createTextNode(' · '), el('span', 'cachetag', 'cache breakpoint' + (block.cache.ttl ? ' ' + block.cache.ttl : '')));
	wrap.append(head);
	if ((block.type === 'text' || block.type === 'tool_result') && hasTags(block.text)) {
		wrap.append(taggedText(block.text, block.type === 'text'));
		return wrap;
	}
	const body = el('pre', block.type === 'text' ? 'prose' : '', block.text || '');
	if (block.type === 'thinking') {
		const fold = el('details');
		fold.append(el('summary', '', 'show thinking'), body);
		wrap.append(fold);
	} else {
		wrap.append(body);
	}
	return wrap;
}

function stripTags(text) { return (text || '').replace(TAG, ' ').replace(/\s+/g, ' ').trim(); }
function preview(blocks) {
	const bits = blocks.map((block) => {
		if (block.type === 'text') return stripTags(block.text);
		if (block.type === 'tool_use') return '→ ' + (block.name || 'tool');
		if (block.type === 'tool_result') {
			const text = stripTags(block.text);
			return (block.isError ? '✗ ' : '← ') + 'result' + (text ? ': ' + text : '');
		}
		return block.type;
	}).filter(Boolean);
	return bits.join(' · ').slice(0, 160) || (blocks.length ? '' : '(empty)');
}

function msgNode(message, { open = false, key } = {}) {
	const node = el('details', 'msg ' + message.role);
	if (key) node.dataset.key = key;
	const summary = el('summary', 'role');
	summary.append(el('span', 'rname', message.role), el('span', 'mpreview', preview(message.blocks)));
	const tags = tagsIn(message.blocks);
	for (const tag of tags.slice(0, 3)) summary.append(el('span', 'chip mini', tagLabel(tag)));
	if (tags.length > 3) summary.append(el('span', 'chip mini', '+' + (tags.length - 3)));
	node.append(summary);
	const fill = () => {
		if (!node.open || node.dataset.filled) return;
		node.dataset.filled = '1';
		if (!message.blocks.length) node.append(el('div', 'block note', '(empty)'));
		for (const block of message.blocks) node.append(blockNode(block));
	};
	node.addEventListener('toggle', fill);
	if (open) { node.open = true; fill(); }
	return node;
}

function partNode(key, title, size, fillBody) {
	const part = el('details', 'part');
	part.dataset.key = key;
	const summary = el('summary', '', title);
	summary.append(el('span', 'psize', size ? ' · ' + size : ''));
	const body = el('div', 'pbody');
	part.append(summary, body);
	part.addEventListener('toggle', () => {
		if (part.open && !body.childNodes.length) fillBody(body);
	});
	return part;
}

function estimateText(sections) {
	const allocated = sections.reduce((sum, section) => sum + (section.allocatedTokens ?? section.estimatedTokens ?? 0), 0);
	if (!allocated) return '';
	const cachedKnown = sections.some((section) => section.cachedTokens != null);
	const cached = sections.reduce((sum, section) => sum + (section.cachedTokens || 0), 0);
	return '≈' + fmt(allocated) + ' tokens' + (cachedKnown ? ', ~' + Math.round(100 * cached / allocated) + '% cached (estimated)' : '');
}

function toolOf(value) {
	const tool = value && typeof value === 'object' ? value : {};
	const fn = tool.function && typeof tool.function === 'object' ? tool.function : tool;
	const { name, description, ...schema } = fn;
	return { name: String(name ?? tool.type ?? 'tool'), description: String(description ?? ''), schema };
}

function systemBlocks(value) {
	if (typeof value === 'string') return [{ type: 'system', text: value }];
	if (Array.isArray(value)) return value.map((part) => ({ ...blockOf(part), type: 'system' }));
	if (value && typeof value === 'object' && 'content' in value) {
		return blocksOf(value.content).map((block) => ({ ...block, type: String(value.role || 'system') }));
	}
	return [{ type: 'system', text: json(value) }];
}

function setupSection(detail, root) {
	const fragment = document.createDocumentFragment();
	fragment.append(el('div', 'section', 'Request setup'));
	const options = detail.sections.filter((section) => section.kind === 'option');
	const instructions = detail.sections.filter((section) => section.kind === 'instruction');
	const tools = detail.sections.filter((section) => section.kind === 'tool');
	if (options.length) {
		fragment.append(partNode('params', 'Request parameters', options.map((section) => section.label).join(', '), (body) => {
			const params = {};
			for (const section of options) params[section.label] = pointerValue(root, section.pointer);
			body.append(el('pre', '', json(params)));
		}));
	}
	if (instructions.length) {
		const blocks = instructions.flatMap((section) => systemBlocks(pointerValue(root, section.pointer)));
		const size = blocks.length + (blocks.length === 1 ? ' block, ' : ' blocks, ')
			+ chars(blocks.reduce((sum, block) => sum + (block.text || '').length, 0));
		fragment.append(partNode('system', 'System prompt', [size, estimateText(instructions)].filter(Boolean).join(' · '), (body) => {
			for (const block of blocks) body.append(blockNode(block));
		}));
	}
	if (tools.length) {
		const list = tools.map((section) => toolOf(pointerValue(root, section.pointer)));
		const size = list.length + ' tools, ' + chars(list.reduce((sum, tool) => sum + tool.description.length, 0));
		fragment.append(partNode('tools', 'Tools offered (' + list.length + ')', [size, estimateText(tools)].filter(Boolean).join(' · '), (body) => {
			for (const tool of list) {
				const node = blockNode({ type: 'tool', name: tool.name, text: tool.description });
				if (Object.keys(tool.schema).length) {
					const schema = el('details');
					schema.append(el('summary', '', 'input schema & settings'), el('pre', '', json(tool.schema)));
					node.append(schema);
				}
				body.append(node);
			}
		}));
	}
	if (!options.length && !instructions.length && !tools.length) {
		fragment.append(el('div', 'note', 'This request has no separate parameters, system prompt, or tools.'));
	}
	return fragment;
}

/** Conversation items in send order, with their index in the conversation array when they have one. */
function transcriptOf(detail, root) {
	const prefix = detail.conversationPointer ? detail.conversationPointer + '/' : null;
	const items = [];
	for (const section of detail.sections) {
		if (section.kind !== 'conversation' && section.kind !== 'reasoning') continue;
		const value = pointerValue(root, section.pointer);
		const index = prefix && section.pointer.startsWith(prefix) ? Number(section.pointer.slice(prefix.length)) : null;
		if (Array.isArray(value) && index === null) {
			for (const item of value) items.push({ message: messageOf(item, section.label), index: null });
		} else {
			items.push({ message: messageOf(value, section.label), index });
		}
	}
	return items;
}

function rawNode(key, title, text) {
	return partNode(key, title, text ? kilobytes(text.length) : '', (body) => {
		let pretty = text;
		try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch {}
		body.append(el('pre', '', pretty));
	});
}

function showDetail(detail, rerender) {
	const pane = $('detail');
	const openKeys = rerender
		? new Set(Array.from(pane.querySelectorAll('details[data-key]'), (node) => node.open ? node.dataset.key : null).filter(Boolean))
		: new Set();
	const scrollTop = pane.scrollTop;
	let root;
	try {
		root = JSON.parse(detail.requestJson);
	} catch (caught) {
		pane.replaceChildren(el('div', 'note bad', 'Could not parse the captured request JSON: ' + caught.message));
		return;
	}
	const usage = detail.usage;
	const transcript = transcriptOf(detail, root);
	const fragment = document.createDocumentFragment();
	fragment.append(el('h2', '', (channelOf(detail) === 'compaction' ? 'Compaction ' : '') + 'Request #' + detail.sequence + ' · ' + short(detail.model)));
	fragment.append(el('div', 'meta', [
		time(detail.requestedAt), who(detail), detail.provider, detail.apiLabel, 'run ' + detail.run + ' turn ' + detail.turn,
		detail.status != null ? 'HTTP ' + detail.status : null,
		detail.correlation === 'ambiguous' ? 'response match ambiguous' : null,
		kilobytes(detail.bytes),
	].filter(Boolean).join(' · ')));

	const kv = el('div', 'kv');
	const recordHit = hit(usage);
	const pairs = [
		['Messages sent', fmt(transcript.length)],
		['Input', usage ? fmt(usage.input) : '…'], ['Cache read', usage ? fmt(usage.cacheRead) : '…'],
		['Cache write', usage ? fmt(usage.cacheWrite) : '…'], ['Output', usage ? fmt(usage.output) : '…'],
		['Hit', recordHit === null ? '…' : Math.round(recordHit * 100) + '%'], ['Seconds', seconds(detail)],
		['Stop', stopOf(detail)], ['Cost', usage ? dashFormatCost(usage.cost?.total || 0, 4) : '…'],
	];
	for (const [label, value] of pairs) {
		const cell = el('div');
		cell.append(el('div', 'k', label), el('div', 'v', value));
		kv.append(cell);
	}
	fragment.append(kv);
	if (detail.diagnostic) fragment.append(el('div', 'note bad', detail.diagnostic));
	if (detail.fidelity === 'pi-preparation') fragment.append(el('div', 'note', 'Pi-level preparation, not the exact provider payload.'));

	fragment.append(setupSection(detail, root));

	fragment.append(el('div', 'section', 'Transcript sent — ' + fmt(transcript.length) + ' messages'));
	const jumps = el('div', 'controls-inline');
	const toNew = el('button', 'jump', 'Jump to new in this request ↓');
	const toResponse = el('button', 'jump', 'Jump to response ↓');
	toNew.type = 'button';
	toResponse.type = 'button';
	jumps.append(toNew, toResponse);
	fragment.append(jumps);
	const shared = detail.sharedPrefix;
	let mark = null;
	transcript.forEach(({ message, index }, position) => {
		const isNew = shared == null || index === null || index >= shared;
		if (!mark && shared != null && isNew && position > 0) {
			mark = el('div', 'newmark', 'New in this request (' + (transcript.length - position) + ' messages)');
			fragment.append(mark);
		}
		const node = msgNode(message, { key: 'msg-' + position });
		if (!isNew) node.classList.add('old');
		fragment.append(node);
	});
	if (!transcript.length) fragment.append(el('div', 'note', 'No conversation items in this request.'));

	const responseHead = el('div', 'section', 'Response');
	fragment.append(responseHead);
	if (detail.assistantJson) {
		let message;
		try { message = JSON.parse(detail.assistantJson); } catch { message = null; }
		if (message?.errorMessage) fragment.append(el('div', 'note bad', String(message.errorMessage)));
		fragment.append(msgNode(message ? messageOf({ ...message, role: 'assistant' }) : { role: 'assistant', blocks: [] }, { open: true, key: 'response' }));
	} else {
		fragment.append(el('div', 'note', detail.state === 'pending' ? 'Waiting for the response…' : 'The response was not kept.'));
	}

	fragment.append(el('div', 'section', 'Raw JSON'));
	fragment.append(rawNode('raw-request', 'Request JSON', detail.requestJson));
	if (detail.assistantJson) fragment.append(rawNode('raw-response', 'Response JSON (Pi-normalized)', detail.assistantJson));

	pane.replaceChildren(fragment);
	for (const node of pane.querySelectorAll('details[data-key]')) {
		if (openKeys.has(node.dataset.key) && !node.open) {
			node.open = true;
			node.dispatchEvent(new Event('toggle'));
		}
	}
	const scrollTo = (node) => { if (node && node.scrollIntoView) node.scrollIntoView({ block: 'start' }); };
	toNew.addEventListener('click', () => scrollTo(mark));
	toResponse.addEventListener('click', () => scrollTo(responseHead));
	if (rerender) pane.scrollTop = scrollTop;
	else if (mark) scrollTo(mark);
}

// ---- wiring ----

follow.addEventListener('change', () => { if (follow.checked) render(); });
$('clear').addEventListener('click', async () => {
	try {
		await requests.mutate('clear', '/api/clear', { method: 'POST' });
	} catch (caught) {
		$('error').classList.remove('hidden');
		$('error').textContent = caught.message;
	}
	epoch = null;
	poll();
});

if (dashboardRequiresLifecycle(requests, {
	fatal: $('error'),
	content: document.querySelector('.split'),
	message: 'The capability token is missing from the URL fragment.',
	disable: ['clear'],
})) {
	poll();
	setInterval(() => { updateStatus(); poll(); }, POLL_MS);
	document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
}
`;
