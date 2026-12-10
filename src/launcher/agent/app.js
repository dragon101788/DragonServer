import { AccountManager } from '/AccountManager.js';
import { AgentAPI, AgentSocket } from './api.js';
import {
    createApprovalCard, createConversationItem, createServiceItem, createToolCard,
    fmtTime, renderMarkdown, toast,
} from './ui.js';

const state = {
    username: '',
    conversations: [],
    services: [],
    currentId: null,
    currentTitle: '新对话',
    busy: false,
    pendingFirstMessage: null,
    blocks: new Map(),
    seenMessages: new Set(),
    tools: new Map(),
    approvals: new Map(),
    approvalByTool: new Map(),
    activeService: null,
    socketOpen: false,
    serviceLogs: [],
};

const dom = {};
let socket = null;
let searchTerm = '';

function cacheDom() {
    const ids = [
        'new-chat-btn', 'host-btn', 'conversation-search', 'conversation-list',
        'service-list', 'service-count', 'status-dot', 'status-text', 'agent-meta',
        'agent-user', 'chat-title', 'chat-subtitle', 'cancel-btn', 'message-scroll',
        'message-list', 'empty-state', 'composer', 'send-btn', 'composer-hint',
        'service-panel', 'svc-dot', 'svc-title', 'svc-close', 'svc-start', 'svc-stop',
        'svc-restart', 'svc-status', 'svc-kind', 'svc-port', 'svc-url', 'svc-path',
        'svc-logs', 'svc-log-refresh', 'zip-input',
    ];
    for (const id of ids) dom[id] = document.getElementById(id);
}

/* ---------------- boot ---------------- */
async function boot() {
    cacheDom();
    bindUi();
    await AccountManager.init();
    state.username = AccountManager.username || AccountManager.session?.username || '';
    if (!state.username) {
        try {
            const session = AccountManager.getUserSession && AccountManager.getUserSession();
            if (session && session.username) state.username = session.username;
        } catch (_) { /* ignore */ }
    }
    dom['agent-user'].textContent = state.username ? `用户: ${state.username}` : '';

    socket = new AgentSocket(onSocketEvent);
    socket.connect();

    await Promise.all([loadConversations(), loadServices(), loadHealth()]);
    setStatus('idle', '待命');
    dom['composer'].focus();
}

async function loadHealth() {
    try {
        const info = await AgentAPI.health();
        updateAgentMeta(info);
    } catch (_) { /* ignore */ }
}

function updateAgentMeta(info) {
    if (!info) return;
    const parts = [];
    if (info.cli_version) parts.push(info.cli_version.replace('Claude Code', 'CC').trim());
    if (info.model) parts.push(info.model);
    if (info.auth_configured === false) parts.push('未配置鉴权');
    dom['agent-meta'].textContent = parts.join(' · ');
    if (info.auth_configured === false) {
        dom['status-text'].textContent = '未配置 Claude Code 鉴权（ccSwitch）';
    }
}

/* ---------------- websocket ---------------- */
function onSocketEvent({ tag, body }) {
    switch (tag) {
        case 'socket_open':
            state.socketOpen = true;
            setStatus(state.busy ? 'thinking' : 'idle');
            if (state.currentId) socket.send('agent_load_history', { conversation_id: state.currentId });
            loadServices();
            break;
        case 'socket_close':
            state.socketOpen = false;
            setStatus('offline', '连接已断开，重连中…');
            break;
        case 'agent_hello':
            updateAgentMeta(body.info || body);
            if (body.username) {
                state.username = body.username;
                dom['agent-user'].textContent = `用户: ${body.username}`;
            }
            break;
        case 'agent_conversations':
            state.conversations = body.conversations || body || [];
            renderConversations();
            break;
        case 'agent_conversation_created':
            upsertConversation(body);
            if (!state.currentId) {
                selectConversation(body, { load: false });
                dom['message-list'].innerHTML = '';
                dom['empty-state'].classList.remove('hidden');
                if (state.pendingFirstMessage) {
                    const text = state.pendingFirstMessage;
                    state.pendingFirstMessage = null;
                    sendToConversation(text);
                }
            }
            break;
        case 'agent_conversation_updated':
            upsertConversation(body);
            break;
        case 'agent_conversation_deleted':
            state.conversations = state.conversations.filter((c) => c.id !== body.conversation_id);
            if (state.currentId === body.conversation_id) clearChat();
            renderConversations();
            break;
        case 'agent_history':
            renderHistory(body);
            break;
        case 'agent_turn_started':
            state.busy = true;
            setBusy(true);
            break;
        case 'agent_status':
            setStatus(body.status || 'idle');
            break;
        case 'agent_block_start':
            onBlockStart(body);
            break;
        case 'agent_delta':
            onBlockDelta(body);
            break;
        case 'agent_block_stop':
            onBlockStop(body);
            break;
        case 'agent_message':
            onMessage(body);
            break;
        case 'agent_tool_use':
            onToolUse(body);
            break;
        case 'agent_tool_result':
            onToolResult(body);
            break;
        case 'agent_approval_request':
            onApprovalRequest(body);
            break;
        case 'agent_approval_resolved':
            onApprovalResolved(body);
            break;
        case 'agent_turn_complete':
            state.busy = false;
            setBusy(false);
            loadConversations();
            break;
        case 'agent_error':
            onAgentError(body);
            break;
        case 'service_updated':
            loadServices();
            if (state.activeService) refreshServicePanel(state.activeService);
            break;
        case 'service_log':
            if (state.activeService && body.service === state.activeService) {
                appendServiceLog(body.line);
            }
            break;
        case 'workspace_progress':
            dom['composer-hint'].textContent = body.line ? String(body.line).slice(0, 80) : '';
            break;
        case 'pong':
            break;
        default:
            break;
    }
}

/* ---------------- conversations ---------------- */
async function loadConversations() {
    try {
        const data = await AgentAPI.conversations();
        state.conversations = data.conversations || [];
        renderConversations();
    } catch (error) {
        console.warn('load conversations failed', error);
    }
}

function upsertConversation(conv) {
    const index = state.conversations.findIndex((c) => c.id === conv.id);
    if (index >= 0) state.conversations[index] = { ...state.conversations[index], ...conv };
    else state.conversations.unshift(conv);
    state.conversations.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
    renderConversations();
    if (state.currentId === conv.id) {
        state.currentTitle = conv.title || '新对话';
        dom['chat-title'].textContent = state.currentTitle;
    }
}

function renderConversations() {
    const list = dom['conversation-list'];
    list.innerHTML = '';
    const filtered = state.conversations.filter((c) =>
        !searchTerm || String(c.title || '').toLowerCase().includes(searchTerm.toLowerCase()));
    if (filtered.length === 0) {
        list.innerHTML = '<div class="px-3 py-2 text-[11px] text-slate-500">暂无对话</div>';
        return;
    }
    for (const conv of filtered) {
        list.appendChild(createConversationItem(conv, {
            active: conv.id === state.currentId,
            onOpen: () => openConversation(conv),
            onRename: () => {
                const title = prompt('重命名对话', conv.title || '');
                if (title !== null) socket.send('agent_rename_conversation', { conversation_id: conv.id, title });
            },
            onDelete: () => {
                if (confirm(`删除对话「${conv.title || '新对话'}」？`)) {
                    socket.send('agent_delete_conversation', { conversation_id: conv.id });
                }
            },
        }));
    }
}

function openConversation(conv) {
    selectConversation(conv, { load: true });
}

function selectConversation(conv, { load = true } = {}) {
    if (load) clearChat();
    state.currentId = conv.id;
    state.currentTitle = conv.title || '新对话';
    dom['chat-title'].textContent = state.currentTitle;
    dom['chat-subtitle'].textContent = conv.updated_at ? `更新于 ${fmtTime(conv.updated_at)}` : '';
    renderConversations();
    if (load) {
        socket.send('agent_load_history', { conversation_id: conv.id });
    }
}

function clearChat() {
    state.currentId = null;
    state.blocks.clear();
    state.seenMessages.clear();
    state.tools.clear();
    state.approvals.clear();
    state.approvalByTool.clear();
    state.busy = false;
    setBusy(false);
    dom['message-list'].innerHTML = '';
    dom['empty-state'].classList.remove('hidden');
    dom['chat-title'].textContent = '新对话';
    dom['chat-subtitle'].textContent = '';
}

function newConversation() {
    if (state.busy) {
        toast('当前对话还在执行，先点击停止或等待完成', 'warning');
        return;
    }
    state.pendingFirstMessage = null;
    clearChat();
    socket.send('agent_new_conversation', {});
}

/* ---------------- history ---------------- */
function renderHistory(data) {
    clearChat();
    const conv = data.conversation || {};
    state.currentId = conv.id;
    state.currentTitle = conv.title || '新对话';
    dom['chat-title'].textContent = state.currentTitle;
    dom['chat-subtitle'].textContent = conv.updated_at ? `更新于 ${fmtTime(conv.updated_at)}` : '';
    renderConversations();

    const items = [];
    for (const message of data.messages || []) {
        items.push({ ts: message.created_at || 0, kind: 'message', data: message });
    }
    for (const tool of data.tool_calls || []) {
        items.push({ ts: tool.started_at || 0, kind: 'tool', data: tool });
    }
    items.sort((a, b) => a.ts - b.ts);

    const pending = new Map();
    for (const approval of data.pending_approvals || []) pending.set(approval.id, approval);

    for (const item of items) {
        if (item.kind === 'message') {
            renderPersistedMessage(item.data);
        } else {
            renderPersistedTool(item.data, pending);
        }
    }
    for (const [id, approval] of pending) {
        if (!state.approvals.has(id)) {
            appendApprovalCard({
                approval_id: id,
                tool_name: approval.tool_name,
                input: approval.input || {},
                summary: approval.summary,
                risk_level: approval.risk_level,
                reason: '等待确认',
                can_always_allow: approval.risk_level === 'low' || approval.risk_level === 'medium',
            });
        }
    }
    dom['empty-state'].classList.add('hidden');
    scrollToBottom(true);
}

function renderPersistedMessage(message) {
    if (state.seenMessages.has(message.id)) return;
    const content = message.content || {};
    if (message.role === 'user') {
        appendUserMessage(message.id, content.text || '');
    } else if (message.kind === 'text') {
        appendAssistantMessage(message.id, content.text || '');
    } else if (message.kind === 'thinking') {
        appendThinkingMessage(message.id, content.text || '');
    }
}

function renderPersistedTool(tool, pendingApprovals) {
    const card = createToolCard({
        tool_use_id: tool.tool_use_id,
        name: tool.tool_name,
        input: tool.input || {},
        risk_level: tool.risk_level,
    });
    if (tool.status === 'running') {
        card.setResult('执行中…', false, 'running');
    } else {
        const resultText = tool.result ? (tool.result.content || JSON.stringify(tool.result)) : '';
        card.setResult(tool.error || resultText || tool.status, tool.status === 'error');
    }
    dom['message-list'].appendChild(card.el);
    state.tools.set(tool.tool_use_id, card);
    for (const approval of pendingApprovals.values()) {
        if (approval.tool_call_id && approval.tool_call_id === tool.tool_use_id) {
            appendApprovalCard({
                approval_id: approval.id,
                tool_name: approval.tool_name,
                input: approval.input || {},
                summary: approval.summary,
                risk_level: approval.risk_level,
                reason: '等待确认',
                can_always_allow: approval.risk_level === 'low' || approval.risk_level === 'medium',
            });
            pendingApprovals.delete(approval.id);
        }
    }
}

/* ---------------- message rendering ---------------- */
function messageBox(role) {
    const row = document.createElement('div');
    if (role === 'user') {
        row.className = 'flex justify-end';
    } else {
        row.className = 'flex items-start gap-3';
        const avatar = document.createElement('div');
        avatar.className = 'w-7 h-7 shrink-0 rounded-lg bg-primary/10 text-primary flex items-center justify-center text-xs mt-0.5';
        avatar.innerHTML = '<i class="fa fa-bolt"></i>';
        row.appendChild(avatar);
    }
    return row;
}

function appendUserMessage(id, text) {
    if (state.seenMessages.has(id)) return;
    state.seenMessages.add(id);
    const row = messageBox('user');
    const bubble = document.createElement('div');
    bubble.className = 'msg-user';
    bubble.textContent = text;
    row.appendChild(bubble);
    dom['message-list'].appendChild(row);
    dom['empty-state'].classList.add('hidden');
    scrollToBottom();
}

function appendAssistantMessage(id, text) {
    if (state.seenMessages.has(id)) return;
    state.seenMessages.add(id);
    const row = messageBox('assistant');
    const content = document.createElement('div');
    content.className = 'message-content flex-1 min-w-0';
    content.innerHTML = renderMarkdown(text);
    row.appendChild(content);
    dom['message-list'].appendChild(row);
    dom['empty-state'].classList.add('hidden');
    scrollToBottom();
}

function appendThinkingMessage(id, text) {
    if (state.seenMessages.has(id)) return;
    state.seenMessages.add(id);
    const row = messageBox('assistant');
    const details = document.createElement('details');
    details.className = 'thinking-box flex-1 min-w-0';
    details.innerHTML = `<summary>思考过程</summary><div class="thinking-text"></div>`;
    details.querySelector('.thinking-text').textContent = text || '';
    row.appendChild(details);
    dom['message-list'].appendChild(row);
    dom['empty-state'].classList.add('hidden');
    scrollToBottom();
}

function onMessage(message) {
    if (!message || !message.id) return;
    if (state.seenMessages.has(message.id)) return;
    const content = message.content || {};
    if (message.role === 'user') appendUserMessage(message.id, content.text || '');
    else if (message.kind === 'text') appendAssistantMessage(message.id, content.text || '');
    else if (message.kind === 'thinking') appendThinkingMessage(message.id, content.text || '');
}

/* ---------------- streaming blocks ---------------- */
function onBlockStart(body) {
    const messageId = body.message_id;
    if (!messageId || state.blocks.has(messageId)) return;
    const row = messageBox('assistant');
    let contentEl;
    let kind = body.kind;
    if (kind === 'thinking') {
        const details = document.createElement('details');
        details.className = 'thinking-box flex-1 min-w-0';
        details.innerHTML = `<summary>思考过程</summary><div class="thinking-text"></div>`;
        details.open = false;
        row.appendChild(details);
        contentEl = details.querySelector('.thinking-text');
    } else {
        const content = document.createElement('div');
        content.className = 'message-content flex-1 min-w-0 streaming-cursor';
        row.appendChild(content);
        contentEl = content;
    }
    dom['message-list'].appendChild(row);
    dom['empty-state'].classList.add('hidden');
    state.blocks.set(messageId, {
        el: row, contentEl, kind, text: '', dirty: false, messageId,
    });
    scrollToBottom();
}

function onBlockDelta(body) {
    const block = state.blocks.get(body.message_id);
    if (!block) return;
    block.text += body.delta || '';
    if (!block.dirty) {
        block.dirty = true;
        requestAnimationFrame(() => {
            block.dirty = false;
            if (block.kind === 'thinking') block.contentEl.textContent = block.text;
            else block.contentEl.innerHTML = renderMarkdown(block.text);
            scrollToBottom();
        });
    }
}

function onBlockStop(body) {
    const block = state.blocks.get(body.message_id);
    if (!block) return;
    if (block.kind === 'thinking') block.contentEl.textContent = block.text;
    else {
        block.contentEl.innerHTML = renderMarkdown(block.text);
        block.contentEl.classList.remove('streaming-cursor');
    }
    state.blocks.delete(body.message_id);
    state.seenMessages.add(body.message_id);
    scrollToBottom();
}

/* ---------------- tools & approvals ---------------- */
function onToolUse(body) {
    if (state.tools.has(body.tool_use_id)) return;
    const card = createToolCard({
        tool_use_id: body.tool_use_id,
        name: body.name,
        input: body.input || {},
        risk_level: body.risk_level,
    });
    card.setResult('执行中…', false, 'running');
    dom['message-list'].appendChild(card.el);
    state.tools.set(body.tool_use_id, card);
    scrollToBottom();
}

function onToolResult(body) {
    const card = state.tools.get(body.tool_use_id);
    if (!card) return;
    card.setResult(body.content || (body.is_error ? '执行失败' : '完成'), !!body.is_error, body.status);
    scrollToBottom();
}

function appendApprovalCard(body) {
    if (state.approvals.has(body.approval_id)) return;
    const card = createApprovalCard(body, (decision) => {
        socket.send('agent_approval_response', {
            approval_id: body.approval_id,
            decision,
            note: decision === 'deny' ? '用户在界面拒绝' : undefined,
        });
    });
    dom['message-list'].appendChild(card.el);
    state.approvals.set(body.approval_id, card);
    scrollToBottom();
}

function onApprovalRequest(body) {
    setStatus('waiting_approval');
    appendApprovalCard(body);
    state.approvalByTool.set(body.tool_use_id, body.approval_id);
    toast(`需要确认：${body.tool_name}`, 'warning');
}

function onApprovalResolved(body) {
    const card = state.approvals.get(body.approval_id);
    if (card) card.resolve(body.status);
    if (body.status === 'allowed' || body.status === 'denied') setStatus('running');
}

/* ---------------- errors ---------------- */
function onAgentError(body) {
    const el = document.createElement('div');
    el.className = 'error-card';
    el.textContent = `${body.code || '错误'}: ${body.message || '未知错误'}`;
    dom['message-list'].appendChild(el);
    toast(body.message || '执行出错', 'error');
    scrollToBottom();
    if (body.code === 'AUTH_FAILED') {
        setStatus('error', '鉴权失败，请检查 ccSwitch');
    }
}

function setStatus(status, text) {
    const dot = dom['status-dot'];
    const colors = {
        idle: 'bg-emerald-400', running: 'bg-primary animate-pulse', thinking: 'bg-primary animate-pulse',
        waiting_approval: 'bg-amber-400 animate-pulse', error: 'bg-red-500', offline: 'bg-slate-500',
    };
    dot.className = `w-2 h-2 rounded-full ${colors[status] || 'bg-emerald-400'}`;
    const labels = {
        idle: '待命', running: '执行中', thinking: '思考中', waiting_approval: '等待确认',
        error: '出错', offline: '已断开',
    };
    dom['status-text'].textContent = text || labels[status] || status;
}

function setBusy(busy) {
    dom['cancel-btn'].classList.toggle('hidden', !busy);
    dom['cancel-btn'].classList.toggle('flex', busy);
    dom['send-btn'].disabled = busy;
    dom['composer-hint'].textContent = busy ? 'AI 正在执行…' : '';
}

/* ---------------- services ---------------- */
async function loadServices() {
    try {
        const data = await AgentAPI.services();
        state.services = data.services || [];
        renderServices();
    } catch (error) {
        console.warn('load services failed', error);
    }
}

function renderServices() {
    const list = dom['service-list'];
    list.innerHTML = '';
    dom['service-count'].textContent = state.services.length ? String(state.services.length) : '';
    if (state.services.length === 0) {
        list.innerHTML = '<div class="px-3 py-2 text-[11px] text-slate-500">暂无托管任务</div>';
        return;
    }
    for (const service of state.services) {
        const item = createServiceItem(service, {
            onOpen: () => openServicePanel(service.name),
            onToggle: () => toggleService(service),
        });
        if (state.activeService === service.name) item.classList.add('active');
        list.appendChild(item);
    }
}

async function toggleService(service) {
    const action = service.running ? 'stop' : 'start';
    try {
        await AgentAPI.serviceAction(service.name, action);
        toast(`${service.name} ${action === 'start' ? '已启动' : '已停止'}`, 'success');
        await loadServices();
        if (state.activeService === service.name) refreshServicePanel(service.name);
    } catch (error) {
        toast(error.message, 'error');
    }
}

async function openServicePanel(name) {
    state.activeService = name;
    dom['service-panel'].classList.remove('hidden');
    dom['service-panel'].classList.add('flex');
    renderServices();
    await refreshServicePanel(name);
}

function closeServicePanel() {
    state.activeService = null;
    dom['service-panel'].classList.add('hidden');
    dom['service-panel'].classList.remove('flex');
    renderServices();
}

async function refreshServicePanel(name) {
    try {
        let detail = state.services.find((s) => s.name === name) || null;
        if (!detail) {
            await loadServices();
            detail = state.services.find((s) => s.name === name) || null;
        }
        if (!detail) return;
        dom['svc-title'].textContent = detail.display_name || detail.name || name;
        dom['svc-status'].textContent = detail.running
            ? (detail.healthy === false ? '运行中（异常）' : '运行中')
            : '已停止';
        dom['svc-kind'].textContent = detail.kind || '-';
        dom['svc-port'].textContent = detail.port || '-';
        dom['svc-path'].textContent = detail.path || '-';
        const url = detail.url || (detail.port ? `http://127.0.0.1:${detail.port}` : '');
        dom['svc-url'].textContent = url || '-';
        dom['svc-url'].href = url || '#';
        dom['svc-dot'].className = `w-2.5 h-2.5 rounded-full ${detail.running ? (detail.healthy === false ? 'bg-amber-400' : 'bg-emerald-400') : 'bg-gray-300'}`;
        const logs = await AgentAPI.serviceLogs(name, 300);
        state.serviceLogs = (logs.lines || []).slice(-500);
        renderServiceLogs();
    } catch (error) {
        toast(error.message, 'error');
    }
}

async function fetchService(name) {
    try {
        const data = await AgentAPI.services();
        state.services = data.services || [];
        return state.services.find((s) => s.name === name) || null;
    } catch (_) {
        return null;
    }
}

function renderServiceLogs() {
    const pre = dom['svc-logs'];
    pre.textContent = state.serviceLogs.length ? state.serviceLogs.join('\n') : '（暂无日志）';
    pre.scrollTop = pre.scrollHeight;
}

function appendServiceLog(line) {
    state.serviceLogs.push(line);
    if (state.serviceLogs.length > 500) state.serviceLogs.shift();
    renderServiceLogs();
}

/* ---------------- host project ---------------- */
async function hostProject() {
    const url = prompt('输入公开 Git 仓库地址（留空则选择本地 zip 文件）');
    if (url === null) return;
    if (url.trim()) {
        await runHost({ type: 'git', url: url.trim() });
    } else {
        dom['zip-input'].click();
    }
}

async function onZipSelected(file) {
    if (!file) return;
    try {
        dom['composer-hint'].textContent = '正在上传 zip…';
        const uploaded = await AgentAPI.workspaceUpload(file);
        await runHost({ type: 'zip', path: uploaded.path, name: file.name.replace(/\.zip$/i, '') });
    } catch (error) {
        toast(error.message, 'error');
    } finally {
        dom['composer-hint'].textContent = '';
    }
}

async function runHost(body) {
    try {
        toast('正在准备项目…', 'info');
        const result = await AgentAPI.workspaceHost(body);
        const detection = result.detection || {};
        const typeLabel = {
            node: 'Node 项目', python: 'Python 项目', bat: '批处理项目', exe: '可执行程序', unknown: '未识别项目',
        }[detection.type] || detection.type;
        toast(`已放到 workspace/${result.slug}（${typeLabel}）`, 'success');
        const install = confirm(`项目已就绪：${result.slug}（${typeLabel}）\n是否现在安装依赖？\nPython 会创建独立 .venv，Node 使用项目内 node_modules。`);
        if (!install) return;
        dom['composer-hint'].textContent = '正在安装依赖，可能需要几分钟…';
        await AgentAPI.workspaceInstall(result.slug);
        dom['composer-hint'].textContent = '';
        const create = confirm('依赖安装完成。是否创建托管服务并启动？');
        if (!create) return;
        const entry = await AgentAPI.workspaceCreateService(result.slug);
        await AgentAPI.serviceAction(entry.name, 'start');
        toast(`服务 ${entry.name} 已启动：${entry.url}`, 'success');
        await loadServices();
        openServicePanel(entry.name);
    } catch (error) {
        toast(error.message, 'error');
    } finally {
        dom['composer-hint'].textContent = '';
    }
}

/* ---------------- composer ---------------- */
function autoGrow() {
    const el = dom['composer'];
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 160) + 'px';
}

function sendCurrent() {
    const text = dom['composer'].value.trim();
    if (!text) return;
    if (state.busy) {
        toast('AI 正在执行，请等待或点击停止', 'warning');
        return;
    }
    dom['composer'].value = '';
    autoGrow();
    if (!state.currentId) {
        state.pendingFirstMessage = text;
        socket.send('agent_new_conversation', {});
        return;
    }
    sendToConversation(text);
}

function sendToConversation(text) {
    socket.send('agent_send', { conversation_id: state.currentId, text });
    state.busy = true;
    setBusy(true);
}

/* ---------------- utils ---------------- */
function isNearBottom() {
    const el = dom['message-scroll'];
    return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
}

function scrollToBottom(force = false) {
    const el = dom['message-scroll'];
    if (force || isNearBottom()) el.scrollTop = el.scrollHeight;
}

/* ---------------- UI events ---------------- */
function bindUi() {
    dom['new-chat-btn'].addEventListener('click', newConversation);
    dom['host-btn'].addEventListener('click', hostProject);
    dom['conversation-search'].addEventListener('input', (event) => {
        searchTerm = event.target.value.trim();
        renderConversations();
    });
    dom['send-btn'].addEventListener('click', sendCurrent);
    dom['composer'].addEventListener('input', autoGrow);
    dom['composer'].addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            sendCurrent();
        }
    });
    dom['cancel-btn'].addEventListener('click', () => {
        if (state.currentId) socket.send('agent_cancel', { conversation_id: state.currentId });
    });
    dom['svc-close'].addEventListener('click', closeServicePanel);
    dom['svc-start'].addEventListener('click', () => servicePanelAction('start'));
    dom['svc-stop'].addEventListener('click', () => servicePanelAction('stop'));
    dom['svc-restart'].addEventListener('click', () => servicePanelAction('restart'));
    dom['svc-log-refresh'].addEventListener('click', () => {
        if (state.activeService) refreshServicePanel(state.activeService);
    });
    dom['zip-input'].addEventListener('change', (event) => {
        const file = event.target.files && event.target.files[0];
        event.target.value = '';
        onZipSelected(file);
    });
    document.querySelectorAll('.suggestion-chip').forEach((chip) => {
        chip.addEventListener('click', () => {
            dom['composer'].value = chip.dataset.prompt || '';
            autoGrow();
            sendCurrent();
        });
    });
    dom['message-scroll'].addEventListener('scroll', () => { /* reserved */ });
}

async function servicePanelAction(action) {
    if (!state.activeService) return;
    try {
        await AgentAPI.serviceAction(state.activeService, action);
        toast('操作成功', 'success');
        await loadServices();
        await refreshServicePanel(state.activeService);
    } catch (error) {
        toast(error.message, 'error');
    }
}

boot().catch((error) => {
    console.error(error);
    toast('启动失败：' + error.message, 'error');
});
