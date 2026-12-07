const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function element(tag, className = '', textContent = '') {
  const classes = new Set();
  return {
    tagName: tag.toUpperCase(), className, textContent, dataset: {}, attributes: {}, children: [],
    hidden: false, open: false, clientHeight: 100, scrollHeight: 300, scrollTop: 0, value: '',
    get firstChild() { return this.children[0]; },
    classList: { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value) },
    append(...children) { this.children.push(...children.flatMap(child => child.tagName === 'FRAGMENT' ? child.children : [child])); },
    replaceChildren(...children) { this.children = []; this.append(...children); },
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    getBoundingClientRect() { return { top: 0 }; }
  };
}

const elements = new Map();
function $(id) {
  if (!elements.has(id)) elements.set(id, element('div'));
  return elements.get(id);
}

const id = 'request-1';
const execCommand = 'Get-ChildItem -LiteralPath "examples"\nGet-Date';
const execInput = JSON.stringify({ cmd: execCommand, workdir: 'examples' });
const execHeader = 'Script completed\r\nWall time 0.6 seconds\r\nOutput:\r\n';
const execOutputParts = ['dir listing\r\nSecond line', '  Another result'];
const execOutput = execOutputParts.join('\n');
const execResult = [execHeader, ...execOutputParts].map(text => ({ type: 'input_text', text }));
const otherToolResult = 'Script completed\nWall time 1 second\nOutput:\nSample shell result';
const startTime = Date.parse('2026-12-07T04:05:06Z') / 1000;
const recordedTime = seconds => ({ internal_chat_message_metadata_passthrough: { create_time: startTime + seconds } });
const utcFormat = options => new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', ...options });
const view = {
  body: { input: [
    { type: 'message', role: 'user', content: 'Check the build' },
    { type: 'function_call', call_id: 'first', name: 'read_log', arguments: '{"line":10}', ...recordedTime(0) },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Read the failure' }], encrypted_content: 'opaque-reasoning' },
    { type: 'custom_tool_call', call_id: 'second', name: 'exec', input: 'ls', ...recordedTime(1) },
    { type: 'function_call_output', call_id: 'first', output: [{ type: 'input_text', text: 'Result needle' }], ...recordedTime(2) },
    { type: 'custom_tool_call_output', call_id: 'second', output: execResult, ...recordedTime(3) },
    { type: 'agent_message', author: 'Main', recipient: 'Worker', content: [{ type: 'input_text', text: 'Review the error' }] },
    { type: 'function_call_output', namespace: 'agent', name: 'codex_apps_open_page', id: 'fco_new', output: '{"page_id":null}',
      internal_chat_message_metadata_passthrough: {} },
    { type: 'function_call_output', id: 'fco_old', output: '<codex_delegation><source_thread_id>12345678-1234-1234-1234-123456789abc</source_thread_id><input>Legacy assignment</input></codex_delegation>' },
    { type: 'function_call_output', namespace: 'agent', id: 'also-an-output', call_id: 'first', name: 'read_log',
      output: 'Later tool output', ...recordedTime(4) },
    { type: 'tool_search_call', id: 'search', arguments: { query: 'build' } },
    { type: 'tool_search_output', call_id: 'search', tools: [{ name: 'inspect_build' }] },
    { type: 'function_call', call_id: 'shell', name: 'exec_command', arguments: execInput },
    { type: 'function_call_output', call_id: 'missing', name: 'exec_command', output: 'Orphan tool result' },
    { type: 'function_call_output', call_id: 'shell', output: otherToolResult },
    { type: 'compaction_trigger' },
    { type: 'compaction', encrypted_content: 'opaque-compaction' },
    { type: 'reasoning', encrypted_content: 'opaque-without-summary', summary: [] },
    { type: 'context_compaction', encrypted_content: 'opaque-context-compaction' },
    { type: 'additional_tools', tools: [{ name: 'hidden_catalog' }] },
    { type: 'configuration_update', reasoning: { effort: 'high' } },
    { type: 'message', role: 'developer', content: 'hidden instruction' },
    { type: 'message', role: 'assistant', content: 'Build checked' }
  ] },
  source_sizes: { '/input/1': 310, '/input/2': 220, '/input/2/encrypted_content': 142, '/input/4': 900 }
};

const context = {
  state: { selected: id, detail: { id } }, $,
  requestBodyView: null, requestBodyCache: null, requestBodySequence: 0, requestBodyTextMode: true,
  requestBodyExportUrl: '', requestBodyHighlight: null, treeQueryTimer: null,
  t: label => label, bytes: value => `${value} B`, uiI18n: { language: 'zh' },
  dateFormat: utcFormat({ month: '2-digit', day: '2-digit' }),
  clockFormat: utcFormat({ hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }),
  timestampFormat: utcFormat({ dateStyle: 'short', timeStyle: 'medium' }),
  el: element, document: { createDocumentFragment: () => element('fragment') },
  URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} }, Blob, clearTimeout,
  api: async route => {
    assert.equal(route, `/api/packets/${id}/export`);
    return { view, metadata: { id } };
  },
  link: (label, onClick) => Object.assign(element('button', '', label), { onClick }),
  renderHeaders() {}, clearCopyFeedback() {}, jsonValueNode: () => element('div'),
  fail(error) { throw error; }
};

vm.createContext(context);
const source = fs.readFileSync('packet_inspector/ui/app.js', 'utf8');
const first = source.indexOf('function requestTextMessages(');
const last = source.indexOf('function packetDiffItems(', first);
assert(first >= 0 && last > first);
vm.runInContext(source.slice(first, last), context);

(async () => {
  await context.loadTree('');
  const messages = context.requestBodyView.messages;
  const rows = $('request-body-text').children;
  assert.deepEqual(rows.map(row => row.dataset.role ?? row.dataset.kind), [
    'user', 'tool-call', 'tool-call', 'agent', 'tool-call', 'tool-call', 'assistant'
  ]);
  assert.equal(messages[1].name, 'read_log');
  assert.equal(messages[2].name, 'exec');
  assert.equal(messages[3].name, 'Main → Worker');
  assert.equal(messages[3].text, 'Review the error');
  assert.equal(messages[4].name, '工具搜索');
  assert.equal(messages[4].parts[1].text, '[\n  {\n    "name": "inspect_build"\n  }\n]');
  assert.equal(context.retainedReasoningItemBytes(view.body.input[2], '/input/2', view.source_sizes, 220), 140);
  assert.equal(rows[1].firstChild.tagName, 'SUMMARY');
  assert.equal(rows[1].open, false);
  const callTime = rows[1].firstChild.children[1];
  assert.equal(callTime.tagName, 'TIME');
  assert.equal(callTime.attributes.datetime, '2026-12-07T04:05:06.000Z');
  assert.equal(callTime.textContent, '12/07 04:05:06');
  assert.deepEqual(rows[2].firstChild.children.map(node => node.textContent), ['ls', '12/07 04:05:07']);
  assert.deepEqual(rows[5].firstChild.children.map(node => node.textContent), [execCommand, '—']);
  const readLogHeadings = rows[1].children[1].children.filter(node => node.className === 'request-tool-detail-heading');
  assert.deepEqual(readLogHeadings.map(node => node.firstChild.textContent), ['调用输入 · read_log', '工具返回', '工具返回']);
  assert.deepEqual(readLogHeadings.slice(1).map(node => node.children[1].firstChild.attributes.datetime),
    ['2026-12-07T04:05:08.000Z', '2026-12-07T04:05:10.000Z']);
  assert.deepEqual(rows[1].children[1].children.filter(node => node.tagName === 'PRE').map(node => node.firstChild.textContent),
    ['{"line":10}', 'Result needle', 'Later tool output']);
  assert.deepEqual(rows[5].children[1].children.filter(node => node.tagName === 'PRE').map(node => node.firstChild.textContent),
    [execInput, otherToolResult]);
  const execPanel = rows[2].children[1];
  const resultHeading = execPanel.children[2];
  assert.equal(resultHeading.firstChild.textContent, '工具返回');
  assert.deepEqual(resultHeading.children[1].children.map(node => node.textContent), ['脚本完成', '0.6 s', '12/07 04:05:09']);
  assert.equal(execPanel.children[3].firstChild.textContent, execOutput);
  const indentedBody = '\r\n  indented result';
  const indentedResult = [execHeader, indentedBody].map(text => ({ type: 'input_text', text }));
  assert.equal(context.requestExecResult(context.requestToolDetailText(indentedResult), indentedResult).body, indentedBody);
  assert.equal(context.requestExecResult(execHeader + indentedBody).body, indentedBody);
  assert.equal(context.requestExecResult('Script completed\nWall time 1 second\nOutput:').body, '');
  assert.equal(context.requestExecResult('Script completed\nWall time 0.6 seconds\nDifferent format'), null);
  const headings = rows.filter(row => row.dataset.kind)
    .flatMap(row => row.firstChild.children.map(child => child.textContent));
  assert.doesNotMatch(headings.join('\n'), /\b\d+ B\b/, 'Chat headings omit byte sizes');

  $('tree-query').value = 'result needle';
  await context.searchBody('result needle');
  assert.equal(rows[1].open, true);
  assert(rows[1].classList.contains('json-focused'));
  assert.deepEqual(Array.from(context.requestTextSearchHits(messages, 'read_log'), hit => hit.index), [1]);
  assert.deepEqual(Array.from(context.requestTextSearchHits(messages, 'Later tool output'), hit => hit.index), [1]);
  assert.deepEqual(Array.from(context.requestTextSearchHits(messages, '-LiteralPath "examples"'), hit => hit.index), [5]);
  assert.equal(context.requestTextSearchHits(messages, 'Read the failure').length, 0);
  assert.equal(context.requestTextSearchHits(messages, 'codex_apps_open_page').length, 0);

  const text = context.requestBodyView.output.text;
  assert.match(text, /工具调用 · read_log · 310 B\n调用输入 · read_log\n\{"line":10\}\n工具返回 · 900 B\nResult needle\n工具返回\nLater tool output/);
  assert(text.includes([execHeader, execOutput].join('\n')), 'Text export keeps the original tool result');
  assert.doesNotMatch(text, /opaque-|hidden_catalog|hidden instruction|Read the failure|压缩状态|触发压缩|Orphan tool result/);
  assert.doesNotMatch(text, /Agent 通知|codex_apps_open_page|page_id|Legacy assignment/);
  $('tree-query').value = '';
  await context.switchRequestBodyTextMode(false);
  assert.deepEqual(JSON.parse(context.requestBodyView.output.text), view.body);
  await context.switchRequestBodyTextMode(true);
  assert.equal($('request-body-text').children[1], rows[1], 'Switching modes preserves the expanded row');

  assert.equal(context.requestTextMessages({ input: 'legacy text' })[0].text, 'legacy text');
  assert.equal(context.requestTextMessages({ messages: [{ role: 'assistant', content: 'legacy message' }] })[0].text, 'legacy message');
  const [localShell, withoutInput] = context.requestTextMessages({ input: [
    { type: 'local_shell_call', id: 'shell', action: { command: ['pwsh', '-NoProfile', 'Get-Date'] } },
    { type: 'function_call', call_id: 'ready', name: 'readiness' },
    { type: 'function_call_output', id: 'shell', output: 'Local result' },
    { type: 'function_call_output', call_id: 'ready', output: 'Ready' }
  ] });
  assert.equal(localShell.preview, 'pwsh -NoProfile Get-Date');
  assert.equal(localShell.parts[1].text, 'Local result');
  assert.equal(withoutInput.preview, 'readiness');
  assert.equal(context.renderRequestTextEntry(withoutInput).firstChild.firstChild.textContent, 'readiness');
  assert.equal(withoutInput.parts[0].text, 'Ready');
  context.state.detail.details_evicted = true;
  await context.loadTree('');
  assert.equal(context.requestBodyView, null);
  assert.equal($('request-body-text').children.length, 0);
  console.log('Request messages: mixed input order, pairing, disclosure, search, export and evicted records passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
