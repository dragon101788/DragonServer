import { AccountManager } from '/AccountManager.js';
import { AgentAPI, AgentSocket } from './api.js';
import {
    createApprovalCard, createConversationItem, createServiceItem, createToolCard,
    fmtTime, renderMarkdown, toast,
} from './ui.js';

const state = {
    username: '',
    isSuperadmin: null,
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
    editService: null,
    userList: [],
    selectedUser: null,
};

const dom = {};
let socket = null;
let searchTerm = '';

function cacheDom() {
    const ids = [
        'new-chat-btn', 'conversation-search', 'conversation-list',
        'sidebar', 'sidebar-width-resizer',
        'conv-count', 'sidebar-split', 'conv-section', 'service-section', 'sidebar-resizer',
        'service-list', 'service-count', 'status-dot', 'status-text', 'agent-meta',
        'agent-user', 'chat-title', 'chat-subtitle', 'cancel-btn', 'message-scroll',
        'message-list', 'empty-state', 'composer', 'send-btn', 'composer-hint',
        'service-panel', 'svc-dot', 'svc-title', 'svc-close', 'svc-edit', 'svc-start', 'svc-stop',
        'svc-restart', 'svc-status', 'svc-kind', 'svc-port', 'svc-url', 'svc-path',
        'svc-logs', 'svc-log-refresh',
        'edit-modal', 'edit-close', 'edit-cancel', 'edit-save', 'edit-name-label',
        'edit-display-name', 'edit-port', 'edit-args', 'edit-args-hint', 'edit-cwd',
        'edit-env', 'edit-startup', 'edit-hint',
        'settings-btn', 'settings-modal', 'settings-close', 'set-autostart',
        'set-close-action', 'set-reset-layout', 'set-username', 'set-new-password',
        'set-confirm-password', 'set-change-password', 'set-export', 'set-clear',
        'set-clear-box', 'set-clear-text', 'set-clear-do', 'set-logout', 'settings-hint',
        'set-password-block', 'set-user-admin', 'set-open-users',
        'user-modal', 'user-close', 'user-list', 'user-hint', 'user-name',
        'user-nickname', 'user-description', 'role-SuperAdmin', 'role-Admin', 'role-User',
        'user-save', 'user-new-password', 'user-reset-password', 'user-token', 'user-delete',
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
    if (typeof info.is_superadmin === 'boolean') {
        state.isSuperadmin = info.is_superadmin;
        applyRolePermissions();
    }
    const parts = [];
    if (info.cli_version) parts.push(info.cli_version.replace('Claude Code', 'CC').trim());
    if (info.model) parts.push(info.model);
    if (info.auth_configured === false) parts.push('未配置鉴权');
    dom['agent-meta'].textContent = parts.join(' · ');
    if (info.auth_configured === false) {
        dom['status-text'].textContent = '未配置 Claude Code 鉴权（ccSwitch）';
    }
}

/* ---------------- role permissions ---------------- */
function applyRolePermissions() {
    const admin = state.isSuperadmin === true;
    dom['service-section'].classList.toggle('hidden', !admin);
    dom['sidebar-resizer'].classList.toggle('hidden', !admin);
    const startup = document.getElementById('set-startup-section');
    if (startup) startup.classList.toggle('hidden', !admin);
    const chips = document.getElementById('suggestion-chips');
    if (chips) chips.classList.toggle('hidden', !admin);
    const desc = document.getElementById('empty-desc');
    if (desc) {
        desc.textContent = admin
            ? '我可以对话、读写项目文件、管理已托管服务，也能把 zip 或 GitHub 项目托管到本机端口。'
            : '我可以陪你聊天，也能查看你 WebDAV 目录里的文件。';
    }
    if (dom['composer']) {
        dom['composer'].placeholder = admin
            ? '描述你想让 AI 做的事，例如：把 workspace 里的项目托管到 9000 端口'
            : '说点什么吧，我可以陪你聊天，也能阅读你 WebDAV 目录里的文件';
    }
    const accountSection = document.getElementById('set-account-section');
    if (accountSection) {
        accountSection.classList.toggle('border-t', admin);
        accountSection.classList.toggle('pt-4', admin);
    }
    if (dom['set-password-block']) {
        dom['set-password-block'].classList.toggle('hidden', admin);
    }
    if (dom['set-user-admin']) {
        dom['set-user-admin'].classList.toggle('hidden', !admin);
    }
    if (!admin) closeUserModal();
    if (!admin) {
        state.services = [];
        renderServices();
        if (state.activeService) closeServicePanel();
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
    dom['conv-count'].textContent = state.conversations.length ? String(state.conversations.length) : '';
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
    if (state.isSuperadmin === false) {
        state.services = [];
        renderServices();
        return;
    }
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

/* ---------------- edit service ---------------- */
async function openEditModal() {
    const name = state.activeService;
    if (!name) return;
    try {
        const detail = await fetchService(name);
        if (!detail) throw new Error('服务不存在');
        state.editService = detail;
        dom['edit-name-label'].textContent = `服务：${detail.name}`;
        dom['edit-display-name'].value = detail.display_name || detail.name || '';
        dom['edit-port'].value = detail.port || '';
        dom['edit-cwd'].value = detail.cwd || '';
        const env = detail.env || {};
        dom['edit-env'].value = Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n');
        dom['edit-startup'].checked = !!detail.startup_with_windows;
        if (Array.isArray(detail.argv)) {
            dom['edit-args'].value = detail.argv.join('\n');
            dom['edit-args-hint'].textContent = '每行一个参数（argv）。';
        } else if (detail.command) {
            dom['edit-args'].value = detail.command;
            dom['edit-args-hint'].textContent = '启动命令，由 cmd /c 执行。';
        } else {
            dom['edit-args'].value = detail.args || '';
            dom['edit-args-hint'].textContent = '启动参数（args），空格分隔。';
        }
        dom['edit-hint'].textContent = '';
        dom['edit-modal'].classList.remove('hidden');
        dom['edit-modal'].classList.add('flex');
        dom['edit-display-name'].focus();
    } catch (error) {
        toast(error.message, 'error');
    }
}

function closeEditModal() {
    state.editService = null;
    dom['edit-modal'].classList.add('hidden');
    dom['edit-modal'].classList.remove('flex');
}

function parseEnvLines(text) {
    const env = {};
    for (const line of String(text || '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const index = trimmed.indexOf('=');
        if (index <= 0) throw new Error(`环境变量格式错误: ${trimmed}`);
        env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
    }
    return env;
}

async function saveEdit() {
    const detail = state.editService;
    if (!detail) return;
    try {
        const updates = {
            display_name: dom['edit-display-name'].value.trim(),
            cwd: dom['edit-cwd'].value.trim(),
            env: parseEnvLines(dom['edit-env'].value),
            startup_with_windows: dom['edit-startup'].checked,
        };
        const portText = dom['edit-port'].value.trim();
        if (portText) {
            const port = Number(portText);
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
                throw new Error('端口必须是 1-65535 的整数');
            }
            updates.port = port;
        }

        const argsText = dom['edit-args'].value;
        if (Array.isArray(detail.argv)) {
            const argv = argsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
            if (!argv.length) throw new Error('启动参数不能为空');
            updates.argv = argv;
        } else if (detail.command) {
            if (!argsText.trim()) throw new Error('启动命令不能为空');
            updates.command = argsText.trim();
        } else {
            updates.args = argsText.trim();
        }

        dom['edit-save'].disabled = true;
        const result = await AgentAPI.updateProgram(detail.name, updates);
        toast('配置已保存', 'success');
        if (result.port_rewritten === false) {
            toast('启动命令里没有找到端口参数，请手动检查启动参数或项目配置', 'warning');
        }
        const needRestart = result.restart_required;
        closeEditModal();
        await loadServices();
        if (state.activeService === detail.name) {
            if (needRestart) {
                try {
                    await AgentAPI.serviceAction(detail.name, 'restart');
                    toast('服务已按新配置重启', 'success');
                } catch (error) {
                    toast(`重启失败：${error.message}`, 'error');
                }
            }
            await refreshServicePanel(detail.name);
        }
    } catch (error) {
        dom['edit-hint'].textContent = error.message;
    } finally {
        dom['edit-save'].disabled = false;
    }
}

/* ---------------- settings ---------------- */
async function openSettings() {
    dom['settings-hint'].textContent = '';
    dom['set-username'].textContent = state.username || '-';
    dom['set-new-password'].value = '';
    dom['set-confirm-password'].value = '';
    dom['set-clear-box'].classList.add('hidden');
    dom['set-clear-box'].classList.remove('flex');
    dom['set-clear-text'].value = '';
    dom['set-clear-do'].disabled = true;
    dom['settings-modal'].classList.remove('hidden');
    dom['settings-modal'].classList.add('flex');
    if (state.isSuperadmin === false) return;
    try {
        const data = await AgentAPI.settings();
        dom['set-autostart'].checked = !!data.autostart;
        dom['set-close-action'].value = data.close_action || 'tray';
        if (data.username) dom['set-username'].textContent = data.username;
    } catch (error) {
        dom['settings-hint'].textContent = error.message;
    }
}

function closeSettings() {
    closeUserModal();
    dom['settings-modal'].classList.add('hidden');
    dom['settings-modal'].classList.remove('flex');
}

async function saveStartupSetting(body) {
    try {
        const data = await AgentAPI.updateSettings(body);
        dom['set-autostart'].checked = !!data.autostart;
        dom['set-close-action'].value = data.close_action || 'tray';
        dom['settings-hint'].textContent = '';
        toast('设置已保存', 'success');
    } catch (error) {
        dom['settings-hint'].textContent = error.message;
        openSettings();
    }
}

function resetLayout() {
    localStorage.removeItem('launcher.sidebarWidth');
    localStorage.removeItem('launcher.sidebarSplit');
    toast('已恢复默认布局', 'success');
    closeSettings();
    setTimeout(() => window.location.reload(), 400);
}

async function changePassword() {
    const password = dom['set-new-password'].value;
    const confirmPassword = dom['set-confirm-password'].value;
    if (password.length < 6) {
        dom['settings-hint'].textContent = '密码至少 6 位';
        return;
    }
    if (password !== confirmPassword) {
        dom['settings-hint'].textContent = '两次输入的密码不一致';
        return;
    }
    try {
        await AgentAPI.changePassword({ new_password: password });
        dom['set-new-password'].value = '';
        dom['set-confirm-password'].value = '';
        dom['settings-hint'].textContent = '';
        toast('密码已修改', 'success');
    } catch (error) {
        dom['settings-hint'].textContent = error.message;
    }
}

function logout() {
    AccountManager.logout();
    window.location.href = '/';
}

async function exportConversations() {
    try {
        dom['settings-hint'].textContent = '正在导出对话…';
        const data = await AgentAPI.conversations();
        const list = data.conversations || [];
        const items = [];
        for (const conv of list) {
            try {
                const history = await AgentAPI.history(conv.id);
                items.push({ ...history, conversation: conv });
            } catch (error) {
                items.push({ conversation: conv, error: error.message });
            }
        }
        const payload = {
            exported_at: new Date().toISOString(),
            username: state.username,
            conversations: items,
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `dragon-conversations-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        dom['settings-hint'].textContent = '';
        toast(`已导出 ${list.length} 个对话`, 'success');
    } catch (error) {
        dom['settings-hint'].textContent = error.message;
    }
}

function showClearBox() {
    dom['set-clear-box'].classList.remove('hidden');
    dom['set-clear-box'].classList.add('flex');
    dom['set-clear-text'].focus();
}

async function clearConversations() {
    if (dom['set-clear-text'].value.trim() !== '清空') return;
    const button = dom['set-clear-do'];
    button.disabled = true;
    try {
        dom['settings-hint'].textContent = '正在清空对话…';
        const data = await AgentAPI.conversations();
        const list = data.conversations || [];
        for (const conv of list) {
            await AgentAPI.remove(conv.id);
        }
        dom['settings-hint'].textContent = '';
        toast(`已清空 ${list.length} 个对话`, 'success');
        closeSettings();
        setTimeout(() => window.location.reload(), 600);
    } catch (error) {
        dom['settings-hint'].textContent = error.message;
        button.disabled = false;
    }
}

/* ---------------- user management ---------------- */
function closeUserModal() {
    if (!dom['user-modal']) return;
    dom['user-modal'].classList.add('hidden');
    dom['user-modal'].classList.remove('flex');
}

function renderUserList() {
    const list = dom['user-list'];
    list.innerHTML = '';
    if (!state.userList.length) {
        const empty = document.createElement('div');
        empty.className = 'px-2 py-2 text-xs text-gray-400';
        empty.textContent = '暂无用户';
        list.appendChild(empty);
        return;
    }
    for (const name of state.userList) {
        const button = document.createElement('button');
        button.className = `w-full text-left px-2 py-1.5 rounded-md truncate ${
            state.selectedUser === name ? 'bg-primary text-white' : 'hover:bg-gray-100 text-gray-600'
        }`;
        button.textContent = name;
        button.addEventListener('click', () => {
            state.selectedUser = name;
            renderUserList();
            loadUserProfile(name);
        });
        list.appendChild(button);
    }
}

async function openUserModal() {
    dom['user-modal'].classList.remove('hidden');
    dom['user-modal'].classList.add('flex');
    dom['user-hint'].textContent = '';
    dom['user-list'].innerHTML = '<div class="px-2 py-2 text-xs text-gray-400">加载中…</div>';
    try {
        const users = await AgentAPI.users();
        state.userList = Array.isArray(users) ? users : [];
        if (!state.selectedUser || !state.userList.includes(state.selectedUser)) {
            state.selectedUser = state.userList.includes(state.username)
                ? state.username
                : (state.userList[0] || null);
        }
        renderUserList();
        if (state.selectedUser) {
            await loadUserProfile(state.selectedUser);
        } else {
            dom['user-name'].textContent = '';
        }
    } catch (error) {
        dom['user-hint'].textContent = error.message;
    }
}

async function loadUserProfile(username) {
    dom['user-hint'].textContent = '';
    try {
        const profile = await AgentAPI.userProfile(username);
        dom['user-name'].textContent = username;
        dom['user-nickname'].value = profile.nickname || '';
        dom['user-description'].value = profile.description || '';
        const roles = Array.isArray(profile.role)
            ? profile.role
            : (profile.role ? [profile.role] : []);
        for (const role of ['SuperAdmin', 'Admin', 'User']) {
            dom[`role-${role}`].checked = roles.includes(role);
        }
        dom['user-new-password'].value = '';
        dom['user-delete'].disabled = username === state.username;
        dom['user-delete'].classList.toggle('opacity-40', username === state.username);
    } catch (error) {
        dom['user-hint'].textContent = error.message;
    }
}

async function saveUser() {
    const username = state.selectedUser;
    if (!username) return;
    const roles = ['SuperAdmin', 'Admin', 'User'].filter((role) => dom[`role-${role}`].checked);
    if (!roles.length) {
        dom['user-hint'].textContent = '至少选择一个角色';
        return;
    }
    try {
        await AgentAPI.updateUserProfile(username, {
            nickname: dom['user-nickname'].value.trim(),
            description: dom['user-description'].value.trim(),
            role: roles,
        });
        dom['user-hint'].textContent = '已保存';
        toast('用户资料已更新', 'success');
        await loadUserProfile(username);
        if (username === state.username) await loadHealth();
    } catch (error) {
        dom['user-hint'].textContent = error.message;
    }
}

async function resetUserPassword() {
    const username = state.selectedUser;
    if (!username) return;
    const password = dom['user-new-password'].value;
    if (password.length < 6) {
        dom['user-hint'].textContent = '密码至少 6 位';
        return;
    }
    try {
        await AgentAPI.resetUserPassword(username, password);
        dom['user-new-password'].value = '';
        dom['user-hint'].textContent = `已重置 ${username} 的密码`;
        toast('密码已重置', 'success');
    } catch (error) {
        dom['user-hint'].textContent = error.message;
    }
}

async function copyUserToken() {
    const username = state.selectedUser;
    if (!username) return;
    try {
        const data = await AgentAPI.getUserToken(username);
        const token = data && (data.access_token || data.token);
        if (!token) throw new Error('未返回令牌');
        try {
            await navigator.clipboard.writeText(token);
            toast('令牌已复制到剪贴板', 'success');
        } catch (_) {
            window.prompt('令牌（手动复制）', token);
        }
    } catch (error) {
        dom['user-hint'].textContent = error.message;
    }
}

async function deleteSelectedUser() {
    const username = state.selectedUser;
    if (!username) return;
    if (username === state.username) {
        dom['user-hint'].textContent = '不能删除当前登录用户';
        return;
    }
    if (!confirm(`删除用户 ${username}？\n会连同账户目录及其中 WebDAV 文件一起删除，不可恢复。`)) return;
    try {
        await AgentAPI.deleteUser(username);
        toast('用户已删除', 'success');
        state.selectedUser = null;
        await openUserModal();
    } catch (error) {
        dom['user-hint'].textContent = error.message;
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

/* ---------------- sidebar splitter ---------------- */
const SIDEBAR_SPLIT_KEY = 'launcher.sidebarSplit';

function initSidebarSplit() {
    const split = dom['sidebar-split'];
    const section = dom['service-section'];
    const resizer = dom['sidebar-resizer'];
    if (!split || !section || !resizer) return;

    const MIN_SERVICE = 110;
    const MIN_HISTORY = 150;
    let ratio = Number(localStorage.getItem(SIDEBAR_SPLIT_KEY));
    if (!Number.isFinite(ratio) || ratio <= 0.1 || ratio >= 0.9) ratio = 0.38;

    const totalHeight = () => split.clientHeight - resizer.offsetHeight;
    const clampService = (value) => {
        const total = totalHeight();
        const max = Math.max(MIN_SERVICE, total - MIN_HISTORY);
        return Math.max(MIN_SERVICE, Math.min(value, max));
    };
    const applyRatio = () => {
        const total = totalHeight();
        if (total <= 0) return;
        section.style.flex = `0 0 ${Math.round(clampService(total * ratio))}px`;
    };

    applyRatio();

    let dragging = false;
    let startY = 0;
    let startHeight = 0;

    const onMove = (event) => {
        if (!dragging) return;
        event.preventDefault();
        const height = clampService(startHeight - (event.clientY - startY));
        section.style.flex = `0 0 ${Math.round(height)}px`;
    };

    const stopDrag = () => {
        if (!dragging) return;
        dragging = false;
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', stopDrag);
        window.removeEventListener('pointercancel', stopDrag);
        window.removeEventListener('blur', stopDrag);
        const total = totalHeight();
        if (total > 0) {
            ratio = section.getBoundingClientRect().height / total;
            localStorage.setItem(SIDEBAR_SPLIT_KEY, String(ratio));
        }
    };

    resizer.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        dragging = true;
        startY = event.clientY;
        startHeight = section.getBoundingClientRect().height;
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'row-resize';
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', stopDrag);
        window.addEventListener('pointercancel', stopDrag);
        window.addEventListener('blur', stopDrag);
        event.preventDefault();
    });

    window.addEventListener('resize', applyRatio);
    if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(() => {
            if (!dragging) applyRatio();
        }).observe(split);
    }
}

/* ---------------- sidebar width ---------------- */
const SIDEBAR_WIDTH_KEY = 'launcher.sidebarWidth';

function initSidebarWidth() {
    const sidebar = dom['sidebar'];
    const resizer = dom['sidebar-width-resizer'];
    if (!sidebar || !resizer || !sidebar.parentElement) return;
    const container = sidebar.parentElement;

    const MIN_WIDTH = 220;
    const MIN_MAIN = 480;

    const clampWidth = (value) => {
        const max = Math.max(MIN_WIDTH, container.clientWidth - resizer.offsetWidth - MIN_MAIN);
        return Math.max(MIN_WIDTH, Math.min(value, max));
    };

    let width = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (!Number.isFinite(width) || width < MIN_WIDTH) width = 292;
    width = clampWidth(width);
    sidebar.style.width = `${Math.round(width)}px`;

    let dragging = false;
    let startX = 0;
    let startWidth = 0;

    const onMove = (event) => {
        if (!dragging) return;
        event.preventDefault();
        const next = clampWidth(startWidth + (event.clientX - startX));
        sidebar.style.width = `${Math.round(next)}px`;
    };

    const stopDrag = () => {
        if (!dragging) return;
        dragging = false;
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', stopDrag);
        window.removeEventListener('pointercancel', stopDrag);
        window.removeEventListener('blur', stopDrag);
        width = sidebar.getBoundingClientRect().width;
        localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
    };

    resizer.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        dragging = true;
        startX = event.clientX;
        startWidth = sidebar.getBoundingClientRect().width;
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'col-resize';
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', stopDrag);
        window.addEventListener('pointercancel', stopDrag);
        window.addEventListener('blur', stopDrag);
        event.preventDefault();
    });

    window.addEventListener('resize', () => {
        width = clampWidth(width);
        sidebar.style.width = `${Math.round(width)}px`;
    });
}

/* ---------------- UI events ---------------- */
function bindUi() {
    initSidebarSplit();
    initSidebarWidth();
    dom['new-chat-btn'].addEventListener('click', newConversation);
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
    dom['svc-edit'].addEventListener('click', openEditModal);
    dom['edit-close'].addEventListener('click', closeEditModal);
    dom['edit-cancel'].addEventListener('click', closeEditModal);
    dom['edit-save'].addEventListener('click', saveEdit);
    dom['edit-modal'].addEventListener('click', (event) => {
        if (event.target === dom['edit-modal']) closeEditModal();
    });
    dom['settings-btn'].addEventListener('click', openSettings);
    dom['settings-close'].addEventListener('click', closeSettings);
    dom['settings-modal'].addEventListener('click', (event) => {
        if (event.target === dom['settings-modal']) closeSettings();
    });
    dom['set-autostart'].addEventListener('change', () => {
        saveStartupSetting({ autostart: dom['set-autostart'].checked });
    });
    dom['set-close-action'].addEventListener('change', () => {
        saveStartupSetting({ close_action: dom['set-close-action'].value });
    });
    dom['set-reset-layout'].addEventListener('click', resetLayout);
    dom['set-change-password'].addEventListener('click', changePassword);
    dom['set-export'].addEventListener('click', exportConversations);
    dom['set-clear'].addEventListener('click', showClearBox);
    dom['set-clear-text'].addEventListener('input', () => {
        dom['set-clear-do'].disabled = dom['set-clear-text'].value.trim() !== '清空';
    });
    dom['set-clear-do'].addEventListener('click', clearConversations);
    dom['set-logout'].addEventListener('click', logout);
    dom['set-open-users'].addEventListener('click', openUserModal);
    dom['user-close'].addEventListener('click', closeUserModal);
    dom['user-modal'].addEventListener('click', (event) => {
        if (event.target === dom['user-modal']) closeUserModal();
    });
    dom['user-save'].addEventListener('click', saveUser);
    dom['user-reset-password'].addEventListener('click', resetUserPassword);
    dom['user-token'].addEventListener('click', copyUserToken);
    dom['user-delete'].addEventListener('click', deleteSelectedUser);
    dom['svc-start'].addEventListener('click', () => servicePanelAction('start'));
    dom['svc-stop'].addEventListener('click', () => servicePanelAction('stop'));
    dom['svc-restart'].addEventListener('click', () => servicePanelAction('restart'));
    dom['svc-log-refresh'].addEventListener('click', () => {
        if (state.activeService) refreshServicePanel(state.activeService);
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
