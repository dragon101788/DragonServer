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

async function userRequest(path, { method = 'GET', body = null, username = null } = {}) {
    const headers = {};
    if (body !== null) headers['Content-Type'] = 'application/json';
    if (username) headers['username'] = username;
    return parseResponse(await fetch(path, {
        method,
        credentials: 'same-origin',
        headers,
        body: body !== null ? JSON.stringify(body) : undefined,
    }));
}

export const AgentAPI = {
    settings: () => get('/api/settings'),
    users: () => get('/api/get_dav_users'),
    userProfile: (username) => get(`/api/profile/${encodeURIComponent(username)}`),
    updateUserProfile: (username, body) => userRequest('/api/update_profile', { method: 'POST', body, username }),
    resetUserPassword: (username, new_password) => userRequest('/api/change_password', {
        method: 'POST', body: { new_password }, username,
    }),
    getUserToken: (username) => userRequest('/api/get-user-token', { method: 'POST', body: {}, username }),
    deleteUser: (username) => post('/api/delete_user', { username }),
    updateSettings: (body) => post('/api/settings', body),
    changePassword: (body) => post('/api/change_password', body),
    health: () => get('/api/agent/health'),
    conversations: () => get('/api/agent/conversations'),
    createConversation: (title) => post('/api/agent/conversations', { title }),
    history: (id) => get(`/api/agent/conversations/${id}/history`),
    rename: (id, title) => post(`/api/agent/conversations/${id}/rename`, { title }),
    remove: (id) => post(`/api/agent/conversations/${id}/delete`, {}),
    updateConversationSettings: (id, body) => post(`/api/agent/conversations/${id}/settings`, body),
    compact: (id) => post(`/api/agent/conversations/${id}/compact`, {}),
    agentUpload: (file) => upload('/api/agent/uploads', file),
    agentFileUrl: (storedName, download = false) =>
        `/api/agent/uploads/${encodeURIComponent(storedName)}${download ? '?download=1' : ''}`,
    services: () => get('/api/services'),
    serviceAction: (name, action) => post(`/api/services/${encodeURIComponent(name)}/action`, { action }),
    serviceLogs: (name, lines = 200) => get(`/api/services/${encodeURIComponent(name)}/logs?lines=${lines}`),
    updateProgram: (name, body) => post(`/api/programs/update/${encodeURIComponent(name)}`, body),
    incidents: (status = 'all', limit = 50) =>
        get(`/api/agent/incidents?status=${encodeURIComponent(status)}&limit=${limit}`),
    incident: (id) => get(`/api/agent/incidents/${encodeURIComponent(id)}`),
    decideIncident: (id, action, note = '') =>
        post(`/api/agent/incidents/${encodeURIComponent(id)}/decision`, { action, note }),
    reanalyzeIncident: (id) =>
        post(`/api/agent/incidents/${encodeURIComponent(id)}/reanalyze`, {}),
    notificationStatus: () => get('/api/agent/notifications/status'),
    testNotification: () => post('/api/agent/notifications/test', {}),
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
