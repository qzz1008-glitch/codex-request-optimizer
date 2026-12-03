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
const view = {
  body: { input: [
    { type: 'message', role: 'user', content: 'Check the build' },
    { type: 'function_call', call_id: 'first', name: 'read_log', arguments: '{"line":10}' },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Read the failure' }], encrypted_content: 'opaque-reasoning' },
    { type: 'custom_tool_call', call_id: 'second', name: 'exec', input: 'ls' },
    { type: 'function_call_output', call_id: 'first', output: [{ type: 'input_text', text: 'Result needle' }] },
    { type: 'custom_tool_call_output', call_id: 'second', output: 'dir listing' },
    { type: 'agent_message', author: 'Main', recipient: 'Worker', content: [{ type: 'input_text', text: 'Review the error' }] },
    { type: 'function_call_output', namespace: 'agent', name: 'spawn_agent', id: 'fco_new', output: 'Agent assigned',
      internal_chat_message_metadata_passthrough: {} },
    { type: 'function_call_output', id: 'fco_old', output: '<codex_delegation><source_thread_id>12345678-1234-1234-1234-123456789abc</source_thread_id><input>Legacy assignment</input></codex_delegation>' },
    { type: 'function_call_output', namespace: 'agent', id: 'also-an-output', call_id: 'first', name: 'read_log', output: 'Later tool output' },
    { type: 'tool_search_call', id: 'search', arguments: { query: 'build' } },
    { type: 'tool_search_output', call_id: 'search', tools: [{ name: 'inspect_build' }] },
    { type: 'compaction_trigger' },
    { type: 'compaction', encrypted_content: 'opaque-compaction' },
    { type: 'reasoning', encrypted_content: 'opaque-without-summary', summary: [] },
    { type: 'additional_tools', tools: [{ name: 'hidden_catalog' }] },
    { type: 'configuration_update', reasoning: { effort: 'high' } },
    { type: 'message', role: 'developer', content: 'hidden instruction' },
    { type: 'message', role: 'assistant', content: 'Build checked' }
  ] },
  source_sizes: { '/input/1': 310, '/input/2': 220, '/input/2/encrypted_content': 142, '/input/4': 900, '/input/13': 800 }
};

const context = {
  state: { selected: id, detail: { id } }, $,
  requestBodyView: null, requestBodyCache: null, requestBodySequence: 0, requestBodyTextMode: true,
  requestBodyExportUrl: '', requestBodyHighlight: null, treeQueryTimer: null,
  t: label => label, bytes: value => `${value} B`, uiI18n: { language: 'zh' },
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
    'user', 'tool-call', 'reasoning', 'tool-call', 'tool-output', 'tool-output', 'agent', 'agent', 'agent',
    'tool-output', 'tool-call', 'tool-output', 'compaction', 'compaction', 'reasoning', 'assistant'
  ]);
  assert.equal(messages[4].name, 'read_log');
  assert.equal(messages[5].name, 'exec');
  assert.equal(messages[11].name, '工具搜索');
  assert.equal(messages[6].name, 'Main → Worker');
  assert.equal(messages[8].text, 'Legacy assignment');
  assert.equal(messages[12].label, '触发压缩');
  assert.equal(messages[13].label, '压缩状态');
  assert.equal(messages[2].size, 140, 'Use the captured ciphertext size and exclude JSON quotes');
  assert.equal(rows[1].firstChild.tagName, 'SUMMARY');
  assert.equal(rows[1].children[1].firstChild.tagName, 'CODE');
  assert.equal(rows[2].children[1].textContent, 'Read the failure');
  assert.equal(rows[4].open, false);
  assert.equal(rows[14].tagName, 'DIV', 'A reasoning item with no summary has no disclosure');
  const headings = rows.filter(row => row.dataset.kind)
    .flatMap(row => row.firstChild.children.map(child => child.textContent));
  assert.doesNotMatch(headings.join('\n'), /\b\d+ B\b/, 'Chat headings omit byte sizes');

  $('tree-query').value = 'result needle';
  await context.searchBody('result needle');
  assert.equal(rows[4].open, true);
  assert(rows[4].classList.contains('json-focused'));
  assert.deepEqual(Array.from(context.requestTextSearchHits(messages, 'read_log'), hit => hit.index), [1, 4, 9]);

  const text = context.requestBodyView.output.text;
  assert.match(text, /工具返回 · read_log · 900 B\nResult needle/);
  assert.doesNotMatch(text, /opaque-|hidden_catalog|hidden instruction/);
  $('tree-query').value = '';
  await context.switchRequestBodyTextMode(false);
  assert.deepEqual(JSON.parse(context.requestBodyView.output.text), view.body);
  await context.switchRequestBodyTextMode(true);
  assert.equal($('request-body-text').children[4], rows[4], 'Switching modes preserves the expanded row');

  assert.equal(context.requestTextMessages({ input: 'legacy text' })[0].text, 'legacy text');
  assert.equal(context.requestTextMessages({ messages: [{ role: 'assistant', content: 'legacy message' }] })[0].text, 'legacy message');
  context.state.detail.details_evicted = true;
  await context.loadTree('');
  assert.equal(context.requestBodyView, null);
  assert.equal($('request-body-text').children.length, 0);
  console.log('Request messages: mixed input order, pairing, disclosure, search, export and evicted records passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
