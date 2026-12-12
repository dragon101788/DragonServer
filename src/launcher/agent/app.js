import { AccountManager } from '/AccountManager.js';
import { AgentAPI, AgentSocket } from './api.js';
import {
    createApprovalCard, createConversationItem, createServiceItem, createToolCard,
    fmtTime, renderMarkdown, toast,
} from './ui.js';

const SETTINGS_ONLY = new URLSearchParams(location.search).get('settings') === '1';
if (SETTINGS_ONLY) {
    // 脚本在 body 末尾加载，先隐藏聊天布局，避免设置窗口闪现主界面
    document.body.classList.add('settings-only');
}

const state = {
    username: '',
    isSuperadmin: null,
    conversations: [],
    services: [],
    currentId: null,
    currentTitle: '新对话',
    currentConv: null,
    busy: false,
    pendingFirstMessage: null,
    composerAttachments: [],
    contextUsage: null,
    defaults: { effort: '', maxTurns: 30 },
    incidents: [],
    activeIncidentId: null,
    activeIncident: null,
    incidentFilter: 'open',
    incidentBusy: false,
    notificationStatus: null,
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
        'context-chip', 'compact-btn', 'conv-settings-btn', 'conv-settings-popover',
        'conv-settings-close', 'conv-effort', 'conv-model', 'conv-max-turns',
        'conv-permission-mode', 'mode-chip',
        'conv-settings-save', 'conv-settings-hint',
        'attach-btn', 'file-input', 'attachment-strip', 'drop-overlay',
        'files-btn', 'chat-btn',
        'incidents-btn', 'incident-badge', 'incidents-modal', 'incidents-close',
        'incident-filter', 'incident-refresh', 'incident-list', 'incident-detail',
        'incident-email-status', 'incident-test-email',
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

    if (SETTINGS_ONLY) {
        document.title = '设置 - DragonServer';
        await loadHealth();
        openSettings();
        return;
    }

    socket = new AgentSocket(onSocketEvent);
    socket.connect();

    await Promise.all([loadConversations(), loadServices(), loadHealth()]);
    if (state.isSuperadmin === true) loadIncidents();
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
    state.defaults = {
        effort: info.default_effort || '',
        maxTurns: info.default_max_turns || 30,
    };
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
            if (state.isSuperadmin === true) loadIncidents();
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
                    const draft = state.pendingFirstMessage;
                    state.pendingFirstMessage = null;
                    sendToConversation(typeof draft === 'string'
                        ? { text: draft, attachments: [] }
                        : draft);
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
        case 'agent_context_usage':
            renderContextUsage(body);
            break;
        case 'agent_incident_created':
            upsertIncident(body);
            toast(`服务异常：${body.service || ''}，已生成 AI 分析任务`, 'warning');
            break;
        case 'agent_incident_updated':
            upsertIncident(body);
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
        state.currentConv = { ...(state.currentConv || {}), ...conv };
        state.currentTitle = conv.title || '新对话';
        dom['chat-title'].textContent = state.currentTitle;
        renderModeChip(state.currentConv);
        if (dom['conv-settings-popover'] && !dom['conv-settings-popover'].classList.contains('hidden')) {
            fillConvSettings();
        }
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
    state.currentConv = conv;
    state.currentTitle = conv.title || '新对话';
    dom['chat-title'].textContent = state.currentTitle;
    dom['chat-subtitle'].textContent = conv.updated_at ? `更新于 ${fmtTime(conv.updated_at)}` : '';
    renderModeChip(conv);
    renderConversations();
    if (load) {
        socket.send('agent_load_history', { conversation_id: conv.id });
    }
}

function clearChat() {
    state.currentId = null;
    state.currentConv = null;
    state.blocks.clear();
    state.seenMessages.clear();
    state.tools.clear();
    state.approvals.clear();
    state.approvalByTool.clear();
    state.busy = false;
    setBusy(false);
    clearComposerAttachments();
    renderContextUsage(null);
    renderModeChip(null);
    if (dom['conv-settings-popover']) dom['conv-settings-popover'].classList.add('hidden');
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
    state.currentConv = conv;
    state.currentTitle = conv.title || '新对话';
    dom['chat-title'].textContent = state.currentTitle;
    dom['chat-subtitle'].textContent = conv.updated_at ? `更新于 ${fmtTime(conv.updated_at)}` : '';
    renderContextUsage(data.context_usage || null);
    renderModeChip(conv);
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
    if (message.role === 'system') {
        appendNotice(message.id, content.text || '');
    } else if (message.kind === 'command') {
        appendCommandChip(message.id, content.text || '');
    } else if (message.role === 'user') {
        appendUserMessage(message.id, content.text || '', content.attachments || []);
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

function appendUserMessage(id, text, attachments = []) {
    if (state.seenMessages.has(id)) return;
    state.seenMessages.add(id);
    const row = messageBox('user');
    const bubble = document.createElement('div');
    bubble.className = 'msg-user';
    if (!text) bubble.classList.add('attachments-only');

    if (text) {
        const textEl = document.createElement('div');
        textEl.className = 'msg-text';
        textEl.textContent = text;
        bubble.appendChild(textEl);
    }

    if (attachments && attachments.length) {
        const box = document.createElement('div');
        box.className = 'msg-attachments';
        for (const item of attachments) {
            if (!item || !item.stored_name) continue;
            if (item.kind === 'image') {
                const img = document.createElement('img');
                img.src = AgentAPI.agentFileUrl(item.stored_name);
                img.alt = item.name || '图片';
                img.title = item.name || '';
                img.loading = 'lazy';
                img.addEventListener('click', () => {
                    window.open(img.src, '_blank', 'noopener');
                });
                img.addEventListener('error', () => {
                    img.remove();
                    const miss = document.createElement('span');
                    miss.className = 'attachment-missing';
                    miss.textContent = `${item.name || '图片'}（文件已删除）`;
                    box.appendChild(miss);
                });
                box.appendChild(img);
            } else {
                const link = document.createElement('a');
                link.className = 'msg-file';
                link.href = AgentAPI.agentFileUrl(item.stored_name, true);
                link.download = item.name || item.stored_name;
                link.title = item.name || '';
                const icon = document.createElement('i');
                icon.className = 'fa fa-file-arrow-down';
                const name = document.createElement('span');
                name.className = 'name';
                name.textContent = item.name || item.stored_name;
                link.append(icon, name);
                box.appendChild(link);
            }
        }
        if (box.childNodes.length) bubble.appendChild(box);
    }

    row.appendChild(bubble);
    dom['message-list'].appendChild(row);
    dom['empty-state'].classList.add('hidden');
    scrollToBottom();
}

function appendNotice(id, text) {
    if (state.seenMessages.has(id)) return;
    state.seenMessages.add(id);
    const row = document.createElement('div');
    row.className = 'notice-card';
    row.textContent = text || '';
    dom['message-list'].appendChild(row);
    dom['empty-state'].classList.add('hidden');
    scrollToBottom();
}

function appendCommandChip(id, text) {
    if (state.seenMessages.has(id)) return;
    state.seenMessages.add(id);
    const row = document.createElement('div');
    row.className = 'msg-command';
    const chip = document.createElement('span');
    chip.textContent = text === '/compact' ? '压缩上下文' : (text || '');
    row.appendChild(chip);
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
    if (message.role === 'system') appendNotice(message.id, content.text || '');
    else if (message.kind === 'command') appendCommandChip(message.id, content.text || '');
    else if (message.role === 'user') {
        appendUserMessage(message.id, content.text || '', content.attachments || []);
    } else if (message.kind === 'text') appendAssistantMessage(message.id, content.text || '');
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
    if (dom['attach-btn']) dom['attach-btn'].disabled = busy;
    if (dom['compact-btn']) dom['compact-btn'].disabled = busy;
    if (dom['conv-settings-btn']) dom['conv-settings-btn'].disabled = busy;
    if (dom['conv-settings-save']) dom['conv-settings-save'].disabled = busy;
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
    if (SETTINGS_ONLY) {
        try { window.close(); } catch (_) { /* ignore */ }
        dom['settings-modal'].classList.add('hidden');
        dom['settings-modal'].classList.remove('flex');
        setTimeout(() => {
            if (!window.closed) window.location.href = '/';
        }, 150);
        return;
    }
    dom['settings-modal'].classList.add('hidden');
    dom['settings-modal'].classList.remove('flex');
}

function openSettingsWindow() {
    const url = '/?settings=1&v=1';
    const features = 'width=960,height=820,menubar=no,toolbar=no,location=no,status=no';
    const win = window.open(url, 'dragon-settings', features);
    if (!win) {
        toast('设置窗口被拦截，请允许本站弹窗后重试', 'warning');
        return;
    }
    try { win.focus(); } catch (_) { /* ignore */ }
}

function notifyMainWindowReload() {
    try { localStorage.setItem('launcher.reloadAt', String(Date.now())); } catch (_) { /* ignore */ }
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
    if (SETTINGS_ONLY) {
        notifyMainWindowReload();
        closeSettings();
        return;
    }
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
    if (SETTINGS_ONLY) {
        try { localStorage.setItem('launcher.logoutAt', String(Date.now())); } catch (_) { /* ignore */ }
        closeSettings();
        return;
    }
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
        if (SETTINGS_ONLY) {
            notifyMainWindowReload();
            closeSettings();
            return;
        }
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
const MAX_CHAT_FILE = 50 * 1024 * 1024;
const MAX_CHAT_ATTACHMENTS = 10;
let attachmentSeq = 0;

function autoGrow() {
    const el = dom['composer'];
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 160) + 'px';
}

function sendCurrent() {
    const text = dom['composer'].value.trim();
    const items = state.composerAttachments;
    if (!text && items.length === 0) return;
    if (state.busy) {
        toast('AI 正在执行，请等待或点击停止', 'warning');
        return;
    }
    if (items.some((item) => item.status === 'uploading')) {
        toast('附件仍在上传中，请稍候', 'warning');
        return;
    }
    if (items.some((item) => item.status === 'error')) {
        toast('有附件上传失败，请删除后重试', 'warning');
        return;
    }
    if (!items.length && text === '/compact') {
        dom['composer'].value = '';
        autoGrow();
        compactConversation();
        return;
    }

    const draft = {
        text,
        attachments: items
            .filter((item) => item.status === 'ready' && item.stored_name)
            .map((item) => ({ stored_name: item.stored_name, name: item.name })),
    };
    dom['composer'].value = '';
    autoGrow();
    clearComposerAttachments();

    if (!state.currentId) {
        state.pendingFirstMessage = draft;
        socket.send('agent_new_conversation', {});
        return;
    }
    sendToConversation(draft);
}

function sendToConversation(draft) {
    socket.send('agent_send', {
        conversation_id: state.currentId,
        text: draft.text || '',
        attachments: draft.attachments || [],
    });
    state.busy = true;
    setBusy(true);
}

function formatBytes(size) {
    const value = Number(size) || 0;
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)}MB`;
    if (value >= 1024) return `${(value / 1024).toFixed(0)}KB`;
    return `${value}B`;
}

function uploadFiles(fileList) {
    const files = Array.from(fileList || []).filter((file) => file && file.size > 0);
    if (!files.length) return;
    if (state.composerAttachments.length + files.length > MAX_CHAT_ATTACHMENTS) {
        toast(`最多附加 ${MAX_CHAT_ATTACHMENTS} 个文件`, 'warning');
        return;
    }
    for (const file of files) {
        if (file.size > MAX_CHAT_FILE) {
            toast(`${file.name} 超过 50MB`, 'warning');
            continue;
        }
        const localId = `a${++attachmentSeq}`;
        const record = {
            localId,
            name: file.name,
            size: file.size,
            mime: file.type || '',
            kind: (file.type || '').startsWith('image/') ? 'image' : 'file',
            status: 'uploading',
            previewUrl: null,
        };
        if (record.kind === 'image') {
            try { record.previewUrl = URL.createObjectURL(file); } catch (_) { /* ignore */ }
        }
        state.composerAttachments.push(record);
        renderComposerAttachments();

        AgentAPI.agentUpload(file).then((meta) => {
            Object.assign(record, meta, { status: 'ready' });
            if (meta.kind === 'image' && !record.previewUrl) {
                record.previewUrl = AgentAPI.agentFileUrl(meta.stored_name);
            }
            if (meta.kind !== 'image' && record.previewUrl && record.previewUrl.startsWith('blob:')) {
                URL.revokeObjectURL(record.previewUrl);
                record.previewUrl = null;
            }
            renderComposerAttachments();
        }).catch((error) => {
            record.status = 'error';
            record.error = error.message;
            renderComposerAttachments();
            toast(`${file.name} 上传失败：${error.message}`, 'error');
        });
    }
}

function renderComposerAttachments() {
    const strip = dom['attachment-strip'];
    strip.innerHTML = '';
    if (!state.composerAttachments.length) {
        strip.classList.add('hidden');
        return;
    }
    strip.classList.remove('hidden');
    for (const item of state.composerAttachments) {
        const wrap = document.createElement('div');
        wrap.className = 'attachment-item';
        if (item.status === 'uploading') wrap.classList.add('uploading');
        if (item.status === 'error') wrap.classList.add('error');

        if (item.kind === 'image' && item.previewUrl) {
            const img = document.createElement('img');
            img.className = 'attachment-thumb';
            img.src = item.previewUrl;
            img.alt = item.name || '图片';
            wrap.appendChild(img);
        } else {
            const box = document.createElement('div');
            box.className = 'attachment-file';
            const icon = document.createElement('i');
            icon.className = item.status === 'uploading'
                ? 'fa fa-spinner fa-spin'
                : (item.status === 'error' ? 'fa fa-triangle-exclamation' : 'fa fa-file');
            const name = document.createElement('span');
            name.className = 'name';
            name.textContent = item.name || '文件';
            const size = document.createElement('span');
            size.textContent = formatBytes(item.size);
            size.style.opacity = '.7';
            box.append(icon, name, size);
            wrap.appendChild(box);
        }

        const remove = document.createElement('button');
        remove.className = 'attachment-remove';
        remove.title = '移除';
        remove.innerHTML = '<i class="fa fa-xmark"></i>';
        remove.addEventListener('click', () => removeComposerAttachment(item.localId));
        wrap.appendChild(remove);
        strip.appendChild(wrap);
    }
}

function removeComposerAttachment(localId) {
    const index = state.composerAttachments.findIndex((item) => item.localId === localId);
    if (index < 0) return;
    const [item] = state.composerAttachments.splice(index, 1);
    if (item.previewUrl && item.previewUrl.startsWith('blob:')) {
        try { URL.revokeObjectURL(item.previewUrl); } catch (_) { /* ignore */ }
    }
    renderComposerAttachments();
}

function clearComposerAttachments() {
    for (const item of state.composerAttachments) {
        if (item.previewUrl && item.previewUrl.startsWith('blob:')) {
            try { URL.revokeObjectURL(item.previewUrl); } catch (_) { /* ignore */ }
        }
    }
    state.composerAttachments = [];
    if (dom['attachment-strip']) renderComposerAttachments();
}

/* ---------------- 对话设置 / 压缩 / 上下文 ---------------- */
function fmtNumber(value) {
    try { return Number(value || 0).toLocaleString(); } catch (_) { return String(value || 0); }
}

function renderContextUsage(usage) {
    const chip = dom['context-chip'];
    if (!chip) return;
    state.contextUsage = usage || null;
    chip.classList.remove('warn', 'danger');
    if (!usage) {
        chip.classList.add('hidden');
        chip.textContent = '';
        chip.title = '';
        return;
    }
    const percentage = Number(usage.percentage || 0);
    chip.classList.remove('hidden');
    chip.textContent = `上下文 ${percentage.toFixed(0)}%`;
    chip.title = `${fmtNumber(usage.total_tokens)} / ${fmtNumber(usage.max_tokens)} tokens`
        + (usage.model ? ` · ${usage.model}` : '');
    if (percentage >= 85) chip.classList.add('danger');
    else if (percentage >= 70) chip.classList.add('warn');
}

function renderModeChip(conv) {
    const chip = dom['mode-chip'];
    if (!chip) return;
    const mode = (conv && conv.permission_mode) || 'standard';
    chip.className = 'mode-chip hidden';
    chip.textContent = '';
    chip.title = '';
    if (mode === 'auto') {
        chip.textContent = 'AUTO';
        chip.classList.add('auto');
        chip.classList.remove('hidden');
        chip.title = 'Auto：自动放行低/中风险操作，高风险仍需确认';
    } else if (mode === 'bypass') {
        chip.textContent = 'BYPASS';
        chip.classList.add('bypass');
        chip.classList.remove('hidden');
        chip.title = 'Bypass：跳过人工审批；格式化磁盘等硬拒绝仍保留';
    }
}

function fillConvSettings() {
    const conv = state.currentConv || {};
    const labels = { low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' };
    dom['conv-effort'].value = conv.effort || '';
    dom['conv-model'].value = conv.model || '';
    dom['conv-max-turns'].value = conv.max_turns || '';
    dom['conv-permission-mode'].value = conv.permission_mode || 'standard';
    const defaultEffort = labels[state.defaults.effort] || state.defaults.effort || '全局';
    dom['conv-settings-hint'].textContent =
        `默认：推理深度 ${defaultEffort}，最大轮数 ${state.defaults.maxTurns || 30}`;
}

function openConvSettings() {
    if (!state.currentId) {
        toast('先选择一个对话或发送一条消息', 'warning');
        return;
    }
    fillConvSettings();
    dom['conv-settings-popover'].classList.remove('hidden');
}

function closeConvSettings() {
    dom['conv-settings-popover'].classList.add('hidden');
}

async function saveConvSettings() {
    if (!state.currentId) return;
    const maxTurnsRaw = dom['conv-max-turns'].value.trim();
    const payload = {
        effort: dom['conv-effort'].value || null,
        model: dom['conv-model'].value.trim() || null,
        max_turns: maxTurnsRaw ? Number(maxTurnsRaw) : null,
        permission_mode: dom['conv-permission-mode'].value || 'standard',
    };
    if (payload.max_turns !== null
        && (!Number.isInteger(payload.max_turns) || payload.max_turns < 1 || payload.max_turns > 500)) {
        dom['conv-settings-hint'].textContent = '最大轮数需为 1..500 的整数';
        return;
    }
    const currentMode = (state.currentConv && state.currentConv.permission_mode) || 'standard';
    if (payload.permission_mode === 'bypass' && currentMode !== 'bypass') {
        if (!confirm('Bypass 会跳过所有人工审批，只保留格式化磁盘/rm -rf 等硬性拒绝。确定为当前对话启用？')) {
            dom['conv-permission-mode'].value = currentMode;
            return;
        }
    }
    dom['conv-settings-hint'].textContent = '保存中…';
    try {
        const conv = await AgentAPI.updateConversationSettings(state.currentId, payload);
        state.currentConv = conv;
        upsertConversation(conv);
        fillConvSettings();
        toast('对话设置已保存，下一条消息生效');
        closeConvSettings();
    } catch (error) {
        dom['conv-settings-hint'].textContent = error.message;
    }
}

async function compactConversation() {
    if (!state.currentId) {
        toast('先选择一个对话', 'warning');
        return;
    }
    if (state.busy) {
        toast('AI 正在执行，请等待完成', 'warning');
        return;
    }
    if (!confirm('压缩当前对话上下文？历史消息仍会保留。')) return;
    try {
        await AgentAPI.compact(state.currentId);
        state.busy = true;
        setBusy(true);
    } catch (error) {
        toast(error.message, 'error');
    }
}

/* ---------------- 文件管理器 ---------------- */
function openFilesWindow() {
    const url = `${location.protocol}//${location.hostname}:8800/files/?v=2`;
    const features = 'width=1280,height=860,menubar=no,toolbar=no,location=no,status=no';
    const win = window.open(url, 'dragon-files', features);
    if (!win) {
        toast('弹出窗口被拦截，请允许本站弹窗后重试', 'warning');
        return;
    }
    try { win.focus(); } catch (_) { /* ignore */ }
}

function openChatWindow() {
    const url = `${location.protocol}//${location.hostname}:8800/chat/`;
    const features = 'width=1180,height=820,menubar=no,toolbar=no,location=no,status=no';
    const win = window.open(url, 'dragon-chat', features);
    if (!win) {
        toast('弹出窗口被拦截，请允许本站弹窗后重试', 'warning');
        return;
    }
    try { win.focus(); } catch (_) { /* ignore */ }
}

/* ---------------- AI 任务管理器 ---------------- */
const INCIDENT_SEEN_KEY = 'launcher.incidentSeenAt';
const INCIDENT_KIND_LABELS = {
    crash: '意外退出', unhealthy: '健康异常',
    restart_loop: '重启循环', restart_given_up: '重启放弃',
};
const INCIDENT_STATUS_LABELS = {
    analyzing: '分析中', awaiting_decision: '待决策', recovered: '已恢复',
    resolving: '处理中', resolved: '已解决', ignored: '已忽略',
};
const SEVERITY_LABELS = { low: '低', medium: '中', high: '高', critical: '严重' };

function incidentSeenAt() {
    try { return Number(localStorage.getItem(INCIDENT_SEEN_KEY) || 0); } catch (_) { return 0; }
}

function markIncidentsSeen() {
    try { localStorage.setItem(INCIDENT_SEEN_KEY, String(Date.now())); } catch (_) { /* ignore */ }
    updateIncidentBadge();
}

function incidentOpen(incident) {
    return !['resolved', 'ignored'].includes(incident.status);
}

function updateIncidentBadge() {
    const badge = dom['incident-badge'];
    if (!badge) return;
    const seenAt = incidentSeenAt();
    const unseen = state.incidents.filter(
        (incident) => incidentOpen(incident) && (incident.updated_at || 0) > seenAt);
    badge.textContent = unseen.length ? String(unseen.length) : '';
    badge.classList.toggle('hidden', unseen.length === 0);
}

function severityBadge(severity) {
    if (!severity) return null;
    const span = document.createElement('span');
    span.className = `severity-badge severity-${severity}`;
    span.textContent = SEVERITY_LABELS[severity] || severity;
    return span;
}

function statusBadge(status) {
    const span = document.createElement('span');
    span.className = `incident-status-badge ${status || ''}`;
    span.textContent = INCIDENT_STATUS_LABELS[status] || status || '';
    return span;
}

async function loadIncidents() {
    if (state.isSuperadmin !== true) {
        state.incidents = [];
        renderIncidentList();
        updateIncidentBadge();
        return;
    }
    try {
        const data = await AgentAPI.incidents(state.incidentFilter, 100);
        state.incidents = data.incidents || [];
        renderIncidentList();
        updateIncidentBadge();
    } catch (error) {
        console.warn('load incidents failed', error);
    }
}

function renderIncidentList() {
    const list = dom['incident-list'];
    if (!list) return;
    list.innerHTML = '';
    if (!state.incidents.length) {
        list.innerHTML = '<div class="px-2 py-6 text-center text-xs text-gray-400">暂无事件</div>';
        return;
    }
    for (const incident of state.incidents) {
        const item = document.createElement('div');
        item.className = 'incident-item';
        if (incident.id === state.activeIncidentId) item.classList.add('active');

        const top = document.createElement('div');
        top.className = 'incident-top';
        const sev = severityBadge(incident.severity);
        if (sev) top.appendChild(sev);
        const name = document.createElement('div');
        name.className = 'incident-service';
        name.textContent = incident.service || '';
        top.appendChild(name);
        top.appendChild(statusBadge(incident.status));
        item.appendChild(top);

        const meta = document.createElement('div');
        meta.className = 'incident-meta';
        meta.textContent = [
            INCIDENT_KIND_LABELS[incident.kind] || incident.kind || '',
            fmtTime(incident.created_at),
            incident.occurrences > 1 ? `x${incident.occurrences}` : '',
        ].filter(Boolean).join(' · ');
        item.appendChild(meta);
        item.addEventListener('click', () => openIncident(incident.id));
        list.appendChild(item);
    }
}

function upsertIncident(incident) {
    if (!incident || !incident.id) return;
    if (state.incidentFilter === 'open' && !incidentOpen(incident)) {
        state.incidents = state.incidents.filter((item) => item.id !== incident.id);
        if (state.activeIncidentId === incident.id) {
            AgentAPI.incident(incident.id).then(renderIncidentDetail).catch(() => {});
        }
        renderIncidentList();
        updateIncidentBadge();
        return;
    }
    const index = state.incidents.findIndex((item) => item.id === incident.id);
    if (index >= 0) state.incidents[index] = { ...state.incidents[index], ...incident };
    else state.incidents.unshift(incident);
    state.incidents.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    renderIncidentList();
    updateIncidentBadge();
    if (state.activeIncidentId === incident.id) {
        AgentAPI.incident(incident.id).then(renderIncidentDetail).catch(() => {});
    }
}

function openIncidentsModal() {
    dom['incidents-modal'].classList.remove('hidden');
    loadIncidents();
    loadNotificationStatus();
}

function closeIncidentsModal() {
    dom['incidents-modal'].classList.add('hidden');
}

async function openIncident(incidentId) {
    state.activeIncidentId = incidentId;
    markIncidentsSeen();
    renderIncidentList();
    try {
        const incident = await AgentAPI.incident(incidentId);
        renderIncidentDetail(incident);
    } catch (error) {
        toast(error.message, 'error');
    }
}

function incidentMetaRow(label, value) {
    const row = document.createElement('div');
    row.className = 'text-[12px] text-gray-500';
    const strong = document.createElement('span');
    strong.className = 'text-gray-700';
    strong.textContent = `${label}：`;
    row.appendChild(strong);
    row.appendChild(document.createTextNode(value == null ? '-' : String(value)));
    return row;
}

function renderIncidentDetail(incident) {
    const detail = dom['incident-detail'];
    if (!detail || !incident) return;
    state.activeIncident = incident;
    detail.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'flex items-center gap-2 flex-wrap mb-3';
    const title = document.createElement('div');
    title.className = 'text-lg font-semibold text-gray-800';
    title.textContent = incident.service || '';
    header.appendChild(title);
    const sev = severityBadge(incident.severity);
    if (sev) header.appendChild(sev);
    header.appendChild(statusBadge(incident.status));
    const kind = document.createElement('span');
    kind.className = 'incident-muted';
    kind.textContent = INCIDENT_KIND_LABELS[incident.kind] || incident.kind || '';
    header.appendChild(kind);
    detail.appendChild(header);

    const meta = document.createElement('div');
    meta.className = 'incident-section space-y-1';
    meta.appendChild(incidentMetaRow('时间', fmtTime(incident.created_at)));
    if (incident.details && incident.details.exit_code != null) {
        meta.appendChild(incidentMetaRow('退出码', incident.details.exit_code));
    }
    if (incident.details && incident.details.uptime_sec != null) {
        meta.appendChild(incidentMetaRow('运行时长', `${incident.details.uptime_sec} 秒`));
    }
    if (incident.occurrences > 1) {
        meta.appendChild(incidentMetaRow('重复次数', incident.occurrences));
    }
    const mail = incident.notified_at
        ? `已记录通知（${fmtTime(incident.notified_at)}）${incident.notify_error ? ` · ${incident.notify_error}` : ''}`
        : (incident.notify_error || '未发送');
    meta.appendChild(incidentMetaRow('邮件', mail));
    meta.appendChild(incidentMetaRow('事件 ID', incident.id));
    detail.appendChild(meta);

    const analysis = incident.analysis;
    const analysisSection = document.createElement('div');
    analysisSection.className = 'incident-section';
    const analysisTitle = document.createElement('h3');
    analysisTitle.textContent = 'AI 分析';
    analysisSection.appendChild(analysisTitle);

    const status = incident.analysis_status;
    if (status === 'ok' && analysis) {
        const summary = document.createElement('div');
        summary.className = 'incident-summary';
        summary.textContent = analysis.summary || '';
        analysisSection.appendChild(summary);

        if ((analysis.likely_causes || []).length) {
            const causesTitle = document.createElement('div');
            causesTitle.className = 'incident-muted mt-3 mb-1';
            causesTitle.textContent = '可能原因';
            analysisSection.appendChild(causesTitle);
            for (const cause of analysis.likely_causes) {
                const box = document.createElement('div');
                box.className = 'incident-cause';
                const line = document.createElement('div');
                line.textContent = `${cause.cause}（置信度：${cause.confidence || '-'}）`;
                box.appendChild(line);
                for (const evidence of cause.evidence || []) {
                    const ev = document.createElement('div');
                    ev.className = 'evidence';
                    ev.textContent = `证据：${evidence}`;
                    box.appendChild(ev);
                }
                analysisSection.appendChild(box);
            }
        }

        if ((analysis.recommended_actions || []).length) {
            const actionsTitle = document.createElement('div');
            actionsTitle.className = 'incident-muted mt-3 mb-1';
            actionsTitle.textContent = '建议动作（仅供参考，不会自动执行）';
            analysisSection.appendChild(actionsTitle);
            for (const item of analysis.recommended_actions) {
                const row = document.createElement('div');
                row.className = 'incident-action-row';
                const badge = severityBadge(item.risk);
                if (badge) row.appendChild(badge);
                const text = document.createElement('span');
                text.textContent = `${item.action}：${item.reason || ''}`;
                row.appendChild(text);
                analysisSection.appendChild(row);
            }
        }

        for (const question of analysis.questions_for_owner || []) {
            const q = document.createElement('div');
            q.className = 'incident-muted mt-2';
            q.textContent = `需要确认：${question}`;
            analysisSection.appendChild(q);
        }
    } else {
        const labels = {
            queued: 'AI 分析排队中…', failed: 'AI 分析失败', timeout: 'AI 分析超时',
            skipped: 'AI 分析未启用/已跳过', interrupted: 'AI 分析被中断',
        };
        const note = document.createElement('div');
        note.className = 'incident-muted';
        note.textContent = labels[status] || (status ? `AI 分析状态：${status}` : 'AI 分析中…');
        analysisSection.appendChild(note);
        if (incident.summary) {
            const error = document.createElement('div');
            error.className = 'incident-muted mt-1';
            error.textContent = incident.summary;
            analysisSection.appendChild(error);
        }
    }
    detail.appendChild(analysisSection);

    if (incident.log_excerpt) {
        const logSection = document.createElement('div');
        logSection.className = 'incident-section';
        const logTitle = document.createElement('h3');
        logTitle.textContent = '日志尾部（脱敏）';
        logSection.appendChild(logTitle);
        const pre = document.createElement('pre');
        pre.className = 'incident-log';
        pre.textContent = incident.log_excerpt;
        logSection.appendChild(pre);
        detail.appendChild(logSection);
    }

    const actionSection = document.createElement('div');
    actionSection.className = 'incident-section';
    const noteInput = document.createElement('textarea');
    noteInput.id = 'incident-note';
    noteInput.className = 'incident-note mb-2';
    noteInput.placeholder = '决策备注（可选）';
    noteInput.value = incident.decision_note || '';
    actionSection.appendChild(noteInput);

    const actions = document.createElement('div');
    actions.className = 'incident-actions';
    const terminal = ['resolving', 'resolved', 'ignored'].includes(incident.status);
    const addButton = (label, action, klass) => {
        const button = document.createElement('button');
        button.textContent = label;
        if (klass) button.className = klass;
        button.disabled = state.incidentBusy || terminal;
        button.addEventListener('click', () => decideIncident(action));
        actions.appendChild(button);
    };
    addButton('重启服务', 'restart', 'primary');
    addButton('启动服务', 'start');
    addButton('停止服务', 'stop', 'danger');
    addButton('忽略', 'ignore');
    addButton('标记已解决', 'resolve');

    const reanalyze = document.createElement('button');
    reanalyze.textContent = state.incidentBusy ? '处理中…' : '重新分析';
    reanalyze.disabled = state.incidentBusy || terminal;
    reanalyze.addEventListener('click', reanalyzeIncident);
    actions.appendChild(reanalyze);
    actionSection.appendChild(actions);
    detail.appendChild(actionSection);
}

async function decideIncident(action) {
    const incident = state.activeIncident;
    if (!incident || state.incidentBusy) return;
    if (action === 'restart' && !confirm(`重启服务「${incident.service}」？`)) return;
    if (action === 'stop' && !confirm(`停止服务「${incident.service}」？`)) return;
    const noteInput = document.getElementById('incident-note');
    const note = noteInput ? noteInput.value.trim() : '';
    state.incidentBusy = true;
    renderIncidentDetail(incident);
    try {
        const updated = await AgentAPI.decideIncident(incident.id, action, note);
        state.incidentBusy = false;
        upsertIncident(updated);
        renderIncidentDetail(updated);
        toast('决策已执行');
        loadServices();
    } catch (error) {
        state.incidentBusy = false;
        renderIncidentDetail(incident);
        toast(error.message, 'error');
    }
}

async function reanalyzeIncident() {
    const incident = state.activeIncident;
    if (!incident || state.incidentBusy) return;
    state.incidentBusy = true;
    renderIncidentDetail(incident);
    try {
        await AgentAPI.reanalyzeIncident(incident.id);
        toast('已重新提交 AI 分析');
    } catch (error) {
        toast(error.message, 'error');
    } finally {
        state.incidentBusy = false;
        try {
            const updated = await AgentAPI.incident(incident.id);
            renderIncidentDetail(updated);
        } catch (_) {
            renderIncidentDetail(incident);
        }
    }
}

async function loadNotificationStatus() {
    try {
        const status = await AgentAPI.notificationStatus();
        state.notificationStatus = status;
        let text;
        if (!status.enabled) text = '值守未启用';
        else if (!status.email_enabled) text = '邮件未启用';
        else if (!status.configured) text = `邮件配置不完整：${status.error || ''}`;
        else text = `邮件已配置（${status.recipient_count} 个收件人）${status.dry_run ? ' · dry-run' : ''}`;
        if (dom['incident-email-status']) dom['incident-email-status'].textContent = text;
    } catch (error) {
        if (dom['incident-email-status']) dom['incident-email-status'].textContent = error.message;
    }
}

async function testNotification() {
    if (!dom['incident-test-email']) return;
    dom['incident-test-email'].disabled = true;
    try {
        const result = await AgentAPI.testNotification();
        if (result.sent) toast('测试邮件已发送');
        else if (result.dry_run) toast(`dry-run：已写入 ${result.path || 'log/notifications'}`);
        else toast(result.error || '测试邮件未发送', 'error');
        loadNotificationStatus();
    } catch (error) {
        toast(error.message, 'error');
    } finally {
        dom['incident-test-email'].disabled = false;
    }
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
    dom['composer'].addEventListener('paste', (event) => {
        const files = event.clipboardData && event.clipboardData.files;
        if (files && files.length) {
            event.preventDefault();
            uploadFiles(files);
        }
    });
    dom['attach-btn'].addEventListener('click', () => dom['file-input'].click());
    dom['file-input'].addEventListener('change', () => {
        uploadFiles(dom['file-input'].files);
        dom['file-input'].value = '';
    });
    dom['compact-btn'].addEventListener('click', compactConversation);
    dom['conv-settings-btn'].addEventListener('click', () => {
        if (dom['conv-settings-popover'].classList.contains('hidden')) openConvSettings();
        else closeConvSettings();
    });
    dom['conv-settings-close'].addEventListener('click', closeConvSettings);
    dom['conv-settings-save'].addEventListener('click', saveConvSettings);
    document.addEventListener('click', (event) => {
        if (dom['conv-settings-popover'].classList.contains('hidden')) return;
        if (dom['conv-settings-popover'].contains(event.target)
            || dom['conv-settings-btn'].contains(event.target)) return;
        closeConvSettings();
    });
    dom['files-btn'].addEventListener('click', openFilesWindow);
    dom['chat-btn'].addEventListener('click', openChatWindow);
    // 对话/页面里的 http(s) 链接统一开 Electron 子窗口，避免把启动器本身导航走。
    document.addEventListener('click', (event) => {
        const anchor = event.target && event.target.closest
            ? event.target.closest('a[href]')
            : null;
        if (!anchor || anchor.hasAttribute('download')) return;
        const raw = anchor.getAttribute('href') || '';
        if (!raw || raw.startsWith('#')) return;
        let target;
        try { target = new URL(raw, location.href); } catch (_) { return; }
        if (target.protocol !== 'http:' && target.protocol !== 'https:') return;
        event.preventDefault();
        window.open(target.href, '_blank', 'noopener');
    });
    dom['incidents-btn'].addEventListener('click', openIncidentsModal);
    dom['incidents-close'].addEventListener('click', closeIncidentsModal);
    dom['incidents-modal'].addEventListener('click', (event) => {
        if (event.target === dom['incidents-modal']) closeIncidentsModal();
    });
    dom['incident-filter'].addEventListener('change', () => {
        state.incidentFilter = dom['incident-filter'].value;
        loadIncidents();
    });
    dom['incident-refresh'].addEventListener('click', () => {
        loadIncidents();
        loadNotificationStatus();
    });
    dom['incident-test-email'].addEventListener('click', testNotification);

    let dragDepth = 0;
    document.addEventListener('dragenter', (event) => {
        if (!event.dataTransfer || !Array.from(event.dataTransfer.types || []).includes('Files')) return;
        dragDepth += 1;
        dom['drop-overlay'].classList.remove('hidden');
    });
    document.addEventListener('dragover', (event) => {
        if (event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files')) {
            event.preventDefault();
        }
    });
    document.addEventListener('dragleave', () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) dom['drop-overlay'].classList.add('hidden');
    });
    document.addEventListener('drop', (event) => {
        dragDepth = 0;
        dom['drop-overlay'].classList.add('hidden');
        const files = event.dataTransfer && event.dataTransfer.files;
        if (files && files.length) {
            event.preventDefault();
            uploadFiles(files);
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
    dom['settings-btn'].addEventListener('click', openSettingsWindow);
    if (!SETTINGS_ONLY) {
        window.addEventListener('storage', (event) => {
            if (event.key === 'launcher.reloadAt' || event.key === 'launcher.logoutAt') {
                window.location.reload();
            }
        });
    }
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
