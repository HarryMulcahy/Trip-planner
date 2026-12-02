const app = document.getElementById('app');
const token = localStorage.getItem('token');
let currentUser = null;

async function api(path, method = 'GET', body = null) {
  const res = await fetch('/api' + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : null,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
  return data;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function money(n, currency = 'USD') {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(n);
}

function fmtDate(d) {
  if (!d) return '—';
  const dt = new Date(d + (d.length === 10 ? 'T00:00:00' : ''));
  return isNaN(dt) ? d : dt.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

function fmtTime(t, iso) {
  if (t) return t;
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function errorBox(msg) {
  return msg ? `<div class="error">${esc(msg)}</div>` : '';
}

async function route() {
  const hash = location.hash || '#/';
  const parts = hash.slice(2).split('/');
  app.innerHTML = '';
  try {
    if (!token) return renderAuth();
    currentUser = (await api('/me')).user;
    if (parts[0] === 'trip' && parts[1]) return await renderTrip(Number(parts[1]));
    return await renderHome();
  } catch (err) {
    if (err.message === 'Not authenticated') return renderAuth();
    app.innerHTML = errorBox(err.message);
  }
}

function topbar() {
  return `
    <div class="topbar">
      <div class="brand">Wander<span>.</span></div>
      <div class="row" style="flex:0 1 auto">
        <span class="muted small">${esc(currentUser ? currentUser.username : '')}</span>
        <button class="btn secondary small" id="logout-btn">Log out</button>
      </div>
    </div>`;
}

function renderAuth() {
  app.innerHTML = `
    <div style="max-width:360px;margin:60px auto">
      <div class="card">
        <h1>Wander<span style="color:var(--accent)">.</span></h1>
        <p class="muted">Plan trips with friends. Chat, build the itinerary, split the costs.</p>
        <div id="auth-error"></div>
        <label>Username</label>
        <input id="auth-username" autocomplete="username" />
        <label>Password</label>
        <input id="auth-password" type="password" autocomplete="current-password" />
        <div class="row">
          <button class="btn" id="login-btn">Log in</button>
          <button class="btn secondary" id="register-btn">Register</button>
        </div>
      </div>
    </div>`;
  const doAuth = async (mode) => {
    const errBox = document.getElementById('auth-error');
    errBox.innerHTML = '';
    try {
      const data = await api('/' + mode, 'POST', {
        username: document.getElementById('auth-username').value,
        password: document.getElementById('auth-password').value,
      });
      localStorage.setItem('token', data.token);
      location.hash = '#/';
      route();
    } catch (err) {
      errBox.innerHTML = errorBox(err.message);
    }
  };
  document.getElementById('login-btn').onclick = () => doAuth('login');
  document.getElementById('register-btn').onclick = () => doAuth('register');
  document.getElementById('auth-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') doAuth('login'); });
}

async function renderHome() {
  const { trips } = await api('/trips');
  app.innerHTML = `
    ${topbar()}
    <h1>Your trips</h1>
    <p class="muted">Every trip is its own group — one with your gf, one with the lads.</p>
    <div class="card">
      <h2>Start a new trip</h2>
      <div id="trip-error"></div>
      <div class="row">
        <div><label>Name</label><input id="t-name" placeholder="Lisbon with the lads" /></div>
        <div><label>Destination</label><input id="t-dest" placeholder="Lisbon, Portugal" /></div>
      </div>
      <div class="row">
        <div><label>Start date</label><input id="t-start" type="date" /></div>
        <div><label>End date</label><input id="t-end" type="date" /></div>
      </div>
      <label>Description</label>
      <textarea id="t-desc" placeholder="What's the plan?"></textarea>
      <button class="btn" id="create-trip">Create trip</button>
    </div>
    <div class="trip-grid">
      ${trips.length === 0 ? '<p class="muted">No trips yet. Create your first one above.</p>' : trips.map((t) => `
        <a class="card trip-card" href="#/trip/${t.id}">
          <h2>${esc(t.name)}</h2>
          <div class="dest">${esc(t.destination || 'Somewhere new')}</div>
          <div class="meta">
            <span>${fmtDate(t.start_date)}${t.end_date ? ' → ' + fmtDate(t.end_date) : ''}</span>
            <span>${t.member_count} member${t.member_count === 1 ? '' : 's'}</span>
            <span>${t.message_count} msg</span>
            <span>${money(t.total_cost)}</span>
          </div>
        </a>`).join('')}
    </div>`;
  document.getElementById('logout-btn').onclick = async () => {
    await api('/logout', 'POST').catch(() => {});
    localStorage.removeItem('token');
    location.hash = '#/login';
    renderAuth();
  };
  document.getElementById('create-trip').onclick = async () => {
    const errBox = document.getElementById('trip-error');
    errBox.innerHTML = '';
    try {
      const { trip } = await api('/trips', 'POST', {
        name: document.getElementById('t-name').value,
        destination: document.getElementById('t-dest').value,
        start_date: document.getElementById('t-start').value,
        end_date: document.getElementById('t-end').value,
        description: document.getElementById('t-desc').value,
      });
      location.hash = '#/trip/' + trip.id;
    } catch (err) {
      errBox.innerHTML = errorBox(err.message);
    }
  };
}

const tripState = { trip: null, members: [], tab: 'chat' };

async function renderTrip(tripId) {
  const { trip, members } = await api('/trips/' + tripId);
  tripState.trip = trip;
  tripState.members = members;
  app.innerHTML = `
    ${topbar()}
    <p><a href="#/">&larr; All trips</a></p>
    <div class="card">
      <h1>${esc(trip.name)}</h1>
      <div class="muted">${esc(trip.destination)} ${trip.start_date ? '· ' + fmtDate(trip.start_date) + (trip.end_date ? ' → ' + fmtDate(trip.end_date) : '') : ''}</div>
      ${trip.description ? `<p>${esc(trip.description)}</p>` : ''}
      <div class="row" style="margin-top:10px">
        <div style="flex:3">
          <label>Add a friend by username</label>
          <input id="add-member-input" placeholder="username" />
        </div>
        <button class="btn secondary" id="add-member-btn">Add</button>
      </div>
      <div class="chips" id="member-chips" style="margin-top:8px">
        ${members.map((m) => `<span class="chip on">${esc(m.username)}${m.role === 'owner' ? ' ★' : ''}</span>`).join('')}
      </div>
      <div id="trip-error"></div>
    </div>
    <div class="tabs" id="tabs">
      ${['chat', 'itinerary', 'expenses', 'worthiness'].map((t) => `<button class="tab ${tripState.tab === t ? 'active' : ''}" data-tab="${t}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}
    </div>
    <div id="tab-content"></div>`;
  document.getElementById('logout-btn').onclick = async () => {
    await api('/logout', 'POST').catch(() => {});
    localStorage.removeItem('token');
    renderAuth();
  };
  document.getElementById('add-member-btn').onclick = async () => {
    const errBox = document.getElementById('trip-error');
    errBox.innerHTML = '';
    try {
      const username = document.getElementById('add-member-input').value;
      const data = await api(`/trips/${tripId}/members`, 'POST', { username });
      tripState.members = data.members;
      renderTrip(tripId);
    } catch (err) {
      errBox.innerHTML = errorBox(err.message);
    }
  };
  document.getElementById('tabs').addEventListener('click', (e) => {
    const tab = e.target.dataset.tab;
    if (tab) {
      tripState.tab = tab;
      renderTrip(tripId);
    }
  });
  await renderTab(tripId);
}

async function renderTab(tripId) {
  const box = document.getElementById('tab-content');
  if (tripState.tab === 'chat') return renderChat(box, tripId);
  if (tripState.tab === 'itinerary') return renderItinerary(box, tripId);
  if (tripState.tab === 'expenses') return renderExpenses(box, tripId);
  if (tripState.tab === 'worthiness') return renderWorthiness(box, tripId);
}

async function renderChat(box, tripId) {
  const { messages } = await api(`/trips/${tripId}/chat`);
  box.innerHTML = `
    <div class="card">
      <div id="chat-box">
        ${messages.length === 0 ? '<p class="muted">No messages yet. Start the group chat.</p>' : messages.map((m) => `
          <div class="msg ${m.user_id === currentUser.id ? 'mine' : ''}">
            <div class="who">${esc(m.username)}</div>
            <div>${esc(m.text)}</div>
            <div class="when">${fmtTime('', m.created_at)}</div>
          </div>`).join('')}
      </div>
      <div class="row" style="margin-top:10px">
        <input id="chat-input" placeholder="Message the group..." />
        <button class="btn" id="chat-send">Send</button>
      </div>
    </div>`;
  const chatBox = document.getElementById('chat-box');
  chatBox.scrollTop = chatBox.scrollHeight;
  const send = async () => {
    const input = document.getElementById('chat-input');
    const text = input.value.trim();
    if (!text) return;
    await api(`/trips/${tripId}/chat`, 'POST', { text });
    renderChat(box, tripId);
  };
  document.getElementById('chat-send').onclick = send;
  document.getElementById('chat-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
}

async function renderItinerary(box, tripId) {
  const { items } = await api(`/trips/${tripId}/itinerary`);
  const members = tripState.members;
  box.innerHTML = `
    <div class="card">
      <h2>Add to itinerary</h2>
      <div id="item-error"></div>
      <div class="row">
        <div><label>Type</label><select id="i-type">
          ${['activity', 'hotel', 'transport', 'food', 'other'].map((t) => `<option>${t}</option>`).join('')}
        </select></div>
        <div><label>Title</label><input id="i-title" placeholder="Surf lesson" /></div>
      </div>
      <div class="row">
        <div><label>Date</label><input id="i-date" type="date" /></div>
        <div><label>Time</label><input id="i-time" type="time" /></div>
        <div><label>Price</label><input id="i-price" type="number" min="0" step="0.01" placeholder="0.00" /></div>
        <div><label>Currency</label><input id="i-currency" value="USD" maxlength="3" /></div>
      </div>
      <div class="row">
        <div><label>Paid by</label><select id="i-paid">
          ${members.map((m) => `<option value="${m.id}" ${m.id === currentUser.id ? 'selected' : ''}>${esc(m.username)}</option>`).join('')}
        </select></div>
        <div><label>Ease of access (1–5)</label><select id="i-access">${[1, 2, 3, 4, 5].map((n) => `<option ${n === 3 ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
      </div>
      <label>Split between (click to toggle)</label>
      <div class="chips split-picker" id="i-split">
        ${members.map((m) => `<span class="chip on" data-uid="${m.id}">${esc(m.username)}</span>`).join('')}
      </div>
      <label>Notes</label>
      <textarea id="i-notes" placeholder="Optional details"></textarea>
      <button class="btn" id="add-item">Add item</button>
    </div>
    <div class="card">
      <h2>Itinerary (${items.length})</h2>
      ${items.length === 0 ? '<p class="muted">Nothing planned yet.</p>' : items.map((i) => `
        <div class="item-row">
          <div>
            <span class="badge ${esc(i.type)}">${esc(i.type)}</span>
            <strong>${esc(i.title)}</strong>
            <div class="muted small">
              ${fmtDate(i.date)}${i.time ? ' at ' + esc(i.time) : ''} · paid by ${esc(i.paid_by_username)} · split ${i.split.length || members.length} ways
              ${i.access_rating ? ' · access ' + '★'.repeat(i.access_rating) : ''}
            </div>
            ${i.notes ? `<div class="small">${esc(i.notes)}</div>` : ''}
          </div>
          <div style="text-align:right; white-space:nowrap">
            <strong>${money(i.price, i.currency)}</strong><br/>
            <button class="btn danger small" data-del="${i.id}">Remove</button>
          </div>
        </div>`).join('')}
    </div>`;
  const chips = box.querySelectorAll('#i-split .chip');
  chips.forEach((c) => (c.onclick = () => c.classList.toggle('on')));
  document.getElementById('add-item').onclick = async () => {
    const errBox = document.getElementById('item-error');
    errBox.innerHTML = '';
    try {
      await api(`/trips/${tripId}/itinerary`, 'POST', {
        type: document.getElementById('i-type').value,
        title: document.getElementById('i-title').value,
        date: document.getElementById('i-date').value,
        time: document.getElementById('i-time').value,
        price: document.getElementById('i-price').value,
        currency: document.getElementById('i-currency').value,
        paid_by: Number(document.getElementById('i-paid').value),
        access_rating: Number(document.getElementById('i-access').value),
        split: [...box.querySelectorAll('#i-split .chip.on')].map((c) => Number(c.dataset.uid)),
        notes: document.getElementById('i-notes').value,
      });
      renderItinerary(box, tripId);
    } catch (err) {
      errBox.innerHTML = errorBox(err.message);
    }
  };
  box.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
    await api(`/trips/${tripId}/itinerary/${b.dataset.del}`, 'DELETE');
    renderItinerary(box, tripId);
  }));
}

async function renderExpenses(box, tripId) {
  const data = await api(`/trips/${tripId}/expenses`);
  const { balances, settlements } = data;
  box.innerHTML = `
    <div class="card">
      <h2>Who owes what</h2>
      <table>
        <tr><th>Person</th><th style="text-align:right">Net balance</th></tr>
        ${balances.map((b) => `<tr><td>${esc(b.username)}</td><td style="text-align:right" class="${b.net >= 0 ? 'pos' : 'neg'}">${b.net >= 0 ? '+' : ''}${money(b.net)}</td></tr>`).join('')}
      </table>
    </div>
    <div class="card">
      <h2>Settle up (simplified)</h2>
      ${settlements.length === 0 ? '<p class="muted">All settled. Nobody owes anybody anything.</p>' : settlements.map((s) => `
        <div class="item-row"><div><strong>${esc(s.from)}</strong> pays <strong>${esc(s.to)}</strong></div><div><strong>${money(s.amount)}</strong></div></div>`).join('')}
    </div>`;
}

async function renderWorthiness(box, tripId) {
  const w = await api(`/trips/${tripId}/worthiness`);
  const b = w.breakdown;
  const color = w.score >= 70 ? 'var(--accent-2)' : w.score >= 40 ? 'var(--warn)' : 'var(--danger)';
  box.innerHTML = `
    <div class="card" style="text-align:center">
      <h2>Trip worthiness <span class="muted small">(experimental)</span></h2>
      <div class="score-ring" style="background: radial-gradient(closest-side, var(--panel) 78%, transparent 79% 100%), conic-gradient(${color} ${w.score * 3.6}deg, var(--border) 0deg)">${w.score}</div>
      <div class="muted small">out of 100</div>
    </div>
    <div class="card">
      <h2>Breakdown</h2>
      <div class="kv">
        <span class="k">Activities planned</span><span class="v">${b.activity_count} / ${b.item_count} items</span>
        <span class="k">Total cost</span><span class="v">${money(b.total_cost)}</span>
        <span class="k">Cost per person (${b.member_count} people)</span><span class="v">${money(b.cost_per_person)}</span>
        <span class="k">Cost per activity</span><span class="v">${b.cost_per_activity === null ? '—' : money(b.cost_per_activity)}</span>
        <span class="k">Ease of access</span><span class="v">${b.access_score} / 5</span>
        <span class="k">Quantity score</span><span class="v">${b.quantity_score}</span>
        <span class="k">Access score</span><span class="v">${b.access_norm}</span>
        <span class="k">Value score (cheaper per activity = higher)</span><span class="v">${b.value_score}</span>
      </div>
      <p class="muted small" style="margin-top:14px">${esc(w.note)}</p>
    </div>`;
}

window.addEventListener('hashchange', route);
route();
