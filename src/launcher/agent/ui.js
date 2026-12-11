export function escapeHtml(text) {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function renderMarkdown(text) {
    if (!window.marked || !window.DOMPurify) {
        return escapeHtml(text).replace(/\n/g, '<br>');
    }
    window.marked.setOptions({ gfm: true, breaks: true });
    return window.DOMPurify.sanitize(window.marked.parse(text || ''));
}

export function fmtTime(ms) {
    if (!ms) return '';
    const date = new Date(Number(ms));
    const now = new Date();
    const sameDay = date.toDateString() === now.toDateString();
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    if (sameDay) return `${hh}:${mm}`;
    return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

export function riskMeta(level) {
    const map = {
        low: { label: '低风险', cls: 'risk-low', color: '#059669' },
        medium: { label: '中风险', cls: 'risk-medium', color: '#d97706' },
        high: { label: '高风险', cls: 'risk-high', color: '#dc2626' },
        critical: { label: '严重', cls: 'risk-critical', color: '#7f1d1d' },
    };
    return map[level] || map.medium;
}

export function iconForKind(kind) {
    return {
        python: 'fa-brands fa-python',
        exe: 'fa-windows',
        bat: 'fa-terminal',
        command: 'fa-code',
    }[kind] || 'fa-cube';
}

export function toolInputText(input) {
    if (!input || typeof input !== 'object') return String(input || '');
    if (input.command) return input.command;
    if (input.file_path) return input.file_path;
    if (input.path) return input.path;
    if (input.url) return input.url;
    if (input.name) return input.name;
    if (input.prompt) return input.prompt;
    return JSON.stringify(input, null, 2);
}

export function toolSummary(name, input) {
    const text = toolInputText(input);
    return text.length > 100 ? text.slice(0, 100) + '…' : text;
}

export function createToolCard({ tool_use_id, name, input, risk_level }) {
    const el = document.createElement('div');
    el.className = 'tool-card';
    el.dataset.toolId = tool_use_id || '';
    const risk = riskMeta(risk_level);
    el.innerHTML = `
        <div class="tool-head">
            <i class="fa fa-spinner fa-spin text-primary" data-role="icon"></i>
            <span class="font-medium text-gray-700" data-role="name"></span>
            <span class="risk-badge ${risk.cls}" data-role="risk"></span>
            <span class="text-gray-400 truncate flex-1" data-role="summary"></span>
            <button class="text-gray-400 hover:text-gray-600" data-role="toggle"><i class="fa fa-chevron-down text-xs"></i></button>
        </div>
        <div class="tool-body hidden">
            <div class="text-[11px] text-gray-400 mb-1">输入</div>
            <pre data-role="input"></pre>
            <div class="text-[11px] text-gray-400 mt-2 mb-1" data-role="result-label">结果</div>
            <pre data-role="result"></pre>
        </div>`;
    el.querySelector('[data-role="name"]').textContent = name || '工具';
    el.querySelector('[data-role="summary"]').textContent = toolSummary(name, input);
    el.querySelector('[data-role="risk"]').textContent = risk.label;
    el.querySelector('[data-role="input"]').textContent = toolInputText(input);
    el.querySelector('[data-role="result"]').textContent = '执行中…';
    el.querySelector('[data-role="toggle"]').addEventListener('click', () => {
        el.querySelector('.tool-body').classList.toggle('hidden');
    });

    function setResult(content, isError, status) {
        const icon = el.querySelector('[data-role="icon"]');
        icon.className = isError
            ? 'fa fa-circle-xmark text-danger'
            : (status === 'running' ? 'fa fa-spinner fa-spin text-primary' : 'fa fa-circle-check text-emerald-500');
        const resultEl = el.querySelector('[data-role="result"]');
        resultEl.textContent = content || (isError ? '执行失败' : '完成');
        el.querySelector('[data-role="result-label"]').textContent = isError ? '错误' : '结果';
    }

    return { el, setResult };
}

export function createApprovalCard(body, onRespond) {
    const el = document.createElement('div');
    el.className = 'approval-card';
    el.dataset.approvalId = body.approval_id;
    const risk = riskMeta(body.risk_level);
    const inputText = toolInputText(body.input);
    el.innerHTML = `
        <div class="approval-head">
            <i class="fa fa-triangle-exclamation"></i>
            <span class="font-medium">需要你确认</span>
            <span class="risk-badge ${risk.cls}" data-role="risk"></span>
            <span class="ml-auto text-[11px] text-amber-700" data-role="status"></span>
        </div>
        <div class="px-2.5 pt-2 text-[12px] text-amber-900"><b data-role="tool"></b> · <span data-role="reason"></span></div>
        <pre data-role="input"></pre>
        <div class="approval-actions">
            <button data-decision="allow_once" class="px-3 py-1.5 rounded-md bg-primary text-white text-xs hover:bg-blue-600">允许一次</button>
            <button data-decision="allow_project" class="hidden px-3 py-1.5 rounded-md bg-emerald-600 text-white text-xs hover:bg-emerald-700"></button>
            <button data-decision="allow_always" class="px-3 py-1.5 rounded-md bg-emerald-600 text-white text-xs hover:bg-emerald-700">始终允许</button>
            <button data-decision="deny" class="px-3 py-1.5 rounded-md bg-white border border-red-200 text-danger text-xs hover:bg-red-50">拒绝</button>
        </div>`;
    el.querySelector('[data-role="risk"]').textContent = risk.label;
    el.querySelector('[data-role="tool"]').textContent = body.tool_name || '工具';
    el.querySelector('[data-role="reason"]').textContent = body.reason || body.summary || '';
    el.querySelector('[data-role="input"]').textContent = inputText;
    if (!body.can_always_allow) {
        el.querySelector('[data-decision="allow_always"]').classList.add('hidden');
    }
    if (body.can_grant_project) {
        const projectBtn = el.querySelector('[data-decision="allow_project"]');
        const minutes = Number(body.grant_minutes) || 30;
        projectBtn.textContent = `本对话允许项目命令 ${minutes} 分钟`;
        projectBtn.classList.remove('hidden');
        // 项目授权比“始终允许单条命令”更实用，避免两个绿色按钮混淆
        el.querySelector('[data-decision="allow_always"]').classList.add('hidden');
    }

    const buttons = el.querySelectorAll('button[data-decision]');
    let chosenDecision = null;
    buttons.forEach((button) => {
        button.addEventListener('click', () => {
            const decision = button.dataset.decision;
            chosenDecision = decision;
            buttons.forEach((b) => { b.disabled = true; b.classList.add('opacity-50'); });
            el.querySelector('[data-role="status"]').textContent = decision === 'deny' ? '已拒绝' : '已允许';
            onRespond(decision);
        });
    });

    function resolve(status) {
        buttons.forEach((b) => { b.disabled = true; b.classList.add('opacity-50'); });
        el.querySelector('[data-role="status"]').textContent = {
            allowed: '已允许', denied: '已拒绝', expired: '已过期', canceled: '已取消',
        }[status] || status || '';
        if (status === 'allowed' && chosenDecision === 'allow_project') {
            el.querySelector('[data-role="status"]').textContent = '已允许（项目授权）';
        }
    }

    return { el, resolve };
}

export function createServiceItem(service, handlers) {
    const el = document.createElement('div');
    el.className = 'service-item flex items-center gap-2 px-2 py-1.5 cursor-pointer';
    const dotClass = service.running ? (service.healthy === false ? 'unhealthy' : 'running') : 'stopped';
    el.innerHTML = `
        <span class="service-dot ${dotClass}"></span>
        <div class="min-w-0 flex-1">
            <div class="text-[12.5px] text-slate-200 truncate" data-role="name"></div>
            <div class="text-[10px] text-slate-500 truncate" data-role="meta"></div>
        </div>
        <button class="w-6 h-6 rounded hover:bg-slate-700 text-slate-400" data-role="toggle">
            <i class="fa fa-${service.running ? 'stop' : 'play'} text-[10px]"></i>
        </button>`;
    el.querySelector('[data-role="name"]').textContent = service.display_name || service.name;
    const meta = [];
    if (service.port) meta.push(':' + service.port);
    meta.push(service.running ? (service.healthy === false ? '运行中(异常)' : '运行中') : '已停止');
    el.querySelector('[data-role="meta"]').textContent = meta.join(' · ');
    el.addEventListener('click', () => handlers.onOpen(service));
    el.querySelector('[data-role="toggle"]').addEventListener('click', (event) => {
        event.stopPropagation();
        handlers.onToggle(service);
    });
    return el;
}

export function createConversationItem(conv, { active, onOpen, onRename, onDelete }) {
    const el = document.createElement('div');
    el.className = `conv-item flex items-center gap-1 px-2 py-1.5 cursor-pointer ${active ? 'active' : ''}`;
    el.innerHTML = `
        <span class="flex-1 min-w-0">
            <span class="block text-[12.5px] truncate" data-role="title"></span>
        </span>
        <span class="conv-actions flex items-center gap-0.5">
            <button class="w-5 h-5 rounded hover:bg-slate-700 text-slate-400" data-role="rename" title="重命名"><i class="fa fa-pen text-[9px]"></i></button>
            <button class="w-5 h-5 rounded hover:bg-slate-700 text-slate-400" data-role="delete" title="删除"><i class="fa fa-trash text-[9px]"></i></button>
        </span>`;
    el.querySelector('[data-role="title"]').textContent = conv.title || '新对话';
    el.addEventListener('click', () => onOpen(conv));
    el.querySelector('[data-role="rename"]').addEventListener('click', (event) => {
        event.stopPropagation(); onRename(conv);
    });
    el.querySelector('[data-role="delete"]').addEventListener('click', (event) => {
        event.stopPropagation(); onDelete(conv);
    });
    return el;
}

export function toast(message, type = 'info') {
    const root = document.getElementById('toast-root');
    if (!root) return;
    const el = document.createElement('div');
    const colors = {
        info: 'bg-slate-800', success: 'bg-emerald-600', error: 'bg-red-600', warning: 'bg-amber-600',
    };
    el.className = `${colors[type] || colors.info} text-white text-xs px-3 py-2 rounded-lg shadow-lg max-w-sm`;
    el.textContent = message;
    root.appendChild(el);
    setTimeout(() => { el.classList.add('opacity-0', 'transition-opacity'); }, 3500);
    setTimeout(() => el.remove(), 4200);
}
