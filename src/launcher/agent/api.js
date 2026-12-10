async function parseResponse(response) {
    let data = null;
    try { data = await response.json(); } catch (_) { data = null; }
    if (!response.ok) {
        const detail = (data && (data.detail || data.message)) || response.statusText;
        throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
    }
    return data;
}

async function get(path) {
    return parseResponse(await fetch(path, { credentials: 'same-origin' }));
}

async function post(path, body) {
    return parseResponse(await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
    }));
}

async function upload(path, file) {
    const form = new FormData();
    form.append('file', file);
    return parseResponse(await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        body: form,
    }));
}

export const AgentAPI = {
    settings: () => get('/api/settings'),
    updateSettings: (body) => post('/api/settings', body),
    changePassword: (body) => post('/api/change_password', body),
    health: () => get('/api/agent/health'),
    conversations: () => get('/api/agent/conversations'),
    createConversation: (title) => post('/api/agent/conversations', { title }),
    history: (id) => get(`/api/agent/conversations/${id}/history`),
    rename: (id, title) => post(`/api/agent/conversations/${id}/rename`, { title }),
    remove: (id) => post(`/api/agent/conversations/${id}/delete`, {}),
    services: () => get('/api/services'),
    serviceAction: (name, action) => post(`/api/services/${encodeURIComponent(name)}/action`, { action }),
    serviceLogs: (name, lines = 200) => get(`/api/services/${encodeURIComponent(name)}/logs?lines=${lines}`),
    updateProgram: (name, body) => post(`/api/programs/update/${encodeURIComponent(name)}`, body),
    workspaceUpload: (file) => upload('/api/workspace/upload', file),
    workspaceHost: (body) => post('/api/workspace/host', body),
    workspaceInstall: (slug) => post(`/api/workspace/${encodeURIComponent(slug)}/install`, {}),
    workspaceCreateService: (slug) => post(`/api/workspace/${encodeURIComponent(slug)}/create-service`, {}),
    workspaceRemove: (slug) => post(`/api/workspace/${encodeURIComponent(slug)}/remove`, {}),
};

export class AgentSocket {
    constructor(onEvent) {
        this.onEvent = onEvent;
        this.ws = null;
        this.queue = [];
        this.closedByUser = false;
        this.retry = 0;
    }

    connect() {
        const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
        const url = `${scheme}://${location.host}/api/agent_ws`;
        this.ws = new WebSocket(url);
        this.ws.onopen = () => {
            this.retry = 0;
            this.flush();
            this.onEvent({ tag: 'socket_open', body: {} });
        };
        this.ws.onmessage = (event) => {
            let payload;
            try { payload = JSON.parse(event.data); } catch (_) { return; }
            if (payload && payload.tag) this.onEvent(payload);
        };
        this.ws.onclose = () => {
            this.onEvent({ tag: 'socket_close', body: {} });
            if (!this.closedByUser) {
                this.retry = Math.min(this.retry + 1, 10);
                setTimeout(() => this.connect(), 1000 * this.retry);
            }
        };
        this.ws.onerror = () => { try { this.ws.close(); } catch (_) { /* ignore */ } };
    }

    send(tag, body) {
        const message = JSON.stringify({ tag, body: body || {} });
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(message);
        } else {
            this.queue.push(message);
        }
    }

    flush() {
        const pending = this.queue.splice(0, this.queue.length);
        for (const message of pending) this.ws.send(message);
    }

    close() {
        this.closedByUser = true;
        try { this.ws && this.ws.close(); } catch (_) { /* ignore */ }
    }
}
