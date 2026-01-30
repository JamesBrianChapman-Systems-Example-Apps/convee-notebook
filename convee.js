/**
 * Convee Remixed - Browser-Safe Kernel
 * Fully decentralized, vanilla JS, no backend dependencies
 */

// ========================
// CRYPTOGRAPHIC UTILITIES
// ========================

async function sha256(message) {
  const msgBuffer = new TextEncoder().encode(message);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

function canonicalize(obj) {
  if (Array.isArray(obj)) {
    return obj.map(canonicalize);
  }
  if (obj && typeof obj === 'object') {
    return Object.keys(obj).sort().reduce((acc, k) => {
      acc[k] = canonicalize(obj[k]);
      return acc;
    }, {});
  }
  return obj;
}

function canonString(obj) {
  return JSON.stringify(canonicalize(obj));
}

async function generatePulseHash(pulseData) {
  const copy = { ...pulseData };
  delete copy.hash;
  delete copy.sig;
  return await sha256(canonString(copy));
}

function generateUUID() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

// ========================
// IndexedDB STORAGE
// ========================

const DB_NAME = 'convee-remixed';
const DB_VERSION = 1;
let db = null;

async function initDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      db = request.result;
      resolve(db);
    };
    
    request.onupgradeneeded = (event) => {
      const database = event.target.result;
      
      // Identity store
      if (!database.objectStoreNames.contains('identities')) {
        const identityStore = database.createObjectStore('identities', { keyPath: 'did' });
        identityStore.createIndex('handle', 'handle', { unique: true });
      }
      
      // Pulses store
      if (!database.objectStoreNames.contains('pulses')) {
        const pulseStore = database.createObjectStore('pulses', { keyPath: 'hash' });
        pulseStore.createIndex('issuer', 'issuer', { unique: false });
        pulseStore.createIndex('time', 'time', { unique: false });
        pulseStore.createIndex('action', 'action', { unique: false });
      }
      
      // Posts store
      if (!database.objectStoreNames.contains('posts')) {
        const postStore = database.createObjectStore('posts', { keyPath: 'id' });
        postStore.createIndex('did', 'did', { unique: false });
        postStore.createIndex('createdAt', 'createdAt', { unique: false });
      }
      
      // Repos store
      if (!database.objectStoreNames.contains('repos')) {
        const repoStore = database.createObjectStore('repos', { keyPath: 'id' });
        repoStore.createIndex('did', 'did', { unique: false });
        repoStore.createIndex('path', 'path', { unique: true });
      }
      
      // Commitments store
      if (!database.objectStoreNames.contains('commitments')) {
        const commitmentStore = database.createObjectStore('commitments', { keyPath: 'id' });
        commitmentStore.createIndex('did', 'did', { unique: false });
        commitmentStore.createIndex('status', 'status', { unique: false });
      }
      
      // Kernel state store
      if (!database.objectStoreNames.contains('kernelState')) {
        database.createObjectStore('kernelState', { keyPath: 'id' });
      }
    };
  });
}

async function dbGet(storeName, key) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, 'readonly');
    const store = transaction.objectStore(storeName);
    const request = store.get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function dbPut(storeName, data) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    const request = store.put(data);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function dbGetAll(storeName, indexName = null, direction = 'prev') {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, 'readonly');
    const store = transaction.objectStore(storeName);
    const target = indexName ? store.index(indexName) : store;
    const request = target.openCursor(null, direction);
    const results = [];
    
    request.onsuccess = (event) => {
      const cursor = event.target.result;
      if (cursor) {
        results.push(cursor.value);
        cursor.continue();
      } else {
        resolve(results);
      }
    };
    request.onerror = () => reject(request.error);
  });
}

// ========================
// KERNEL STATE
// ========================

const kernel = {
  head: 'GENESIS',
  index: 0,
  
  async load() {
    const state = await dbGet('kernelState', 'main');
    if (state) {
      this.head = state.head;
      this.index = state.index;
    }
    return this;
  },
  
  async save() {
    await dbPut('kernelState', {
      id: 'main',
      head: this.head,
      index: this.index
    });
  },
  
  async update(newHash) {
    this.head = newHash;
    this.index++;
    await this.save();
  },
  
  getState() {
    return { head: this.head, index: this.index };
  }
};

// ========================
// IDENTITY MANAGEMENT
// ========================

let currentIdentity = null;

async function createIdentity(handle, displayName) {
  const seed = `${handle}-${Date.now()}-${generateUUID()}`;
  const did = `did:convee:${(await sha256(seed)).slice(0, 32)}`;
  const publicKey = (await sha256(`pk-${did}`)).slice(0, 64);
  const address = `convee:${await sha256(did)}`;
  
  const identity = {
    did,
    handle,
    displayName: displayName || handle,
    publicKey,
    address,
    karma: 100, // Starting karma
    trustScore: 1.0,
    streak: 0,
    commitmentsCompleted: 0,
    createdAt: new Date().toISOString()
  };
  
  await dbPut('identities', identity);
  
  // Create genesis pulse for identity
  await createPulse({
    action: 'CREATE_IDENTITY',
    params: { handle, did },
    impact: ['identity'],
    issuer: did
  });
  
  currentIdentity = identity;
  localStorage.setItem('convee-current-did', did);
  
  return identity;
}

async function loadIdentity() {
  const did = localStorage.getItem('convee-current-did');
  if (did) {
    currentIdentity = await dbGet('identities', did);
  }
  return currentIdentity;
}

async function updateIdentityKarma(did, delta) {
  const identity = await dbGet('identities', did);
  if (identity) {
    identity.karma = Math.max(0, identity.karma + delta);
    await dbPut('identities', identity);
    if (currentIdentity && currentIdentity.did === did) {
      currentIdentity = identity;
    }
  }
}

// ========================
// PULSE SYSTEM
// ========================

async function createPulse({ action, params, impact, issuer, capability = null }) {
  const pulseData = {
    v: 1,
    type: 'PULSE',
    parent: kernel.head,
    issuer: issuer || currentIdentity?.did || 'SYSTEM',
    capability,
    action,
    params,
    impact: impact || [],
    time: Date.now(),
    nonce: generateUUID()
  };
  
  pulseData.hash = await generatePulseHash(pulseData);
  pulseData.sig = ''; // Placeholder - would be actual signature
  pulseData.createdAt = new Date().toISOString();
  
  await dbPut('pulses', pulseData);
  await kernel.update(pulseData.hash);
  
  updateUI();
  return pulseData;
}

async function getPulses(limit = 50) {
  const pulses = await dbGetAll('pulses', 'time', 'prev');
  return pulses.slice(0, limit);
}

// ========================
// AI INTEGRATION (OLLAMA)
// ========================

const OLLAMA_URL = 'http://localhost:11434';
let ollamaAvailable = false;

async function checkOllama() {
  try {
    const response = await fetch(`${OLLAMA_URL}/api/tags`, {
      method: 'GET',
      signal: AbortSignal.timeout(2000)
    });
    ollamaAvailable = response.ok;
  } catch {
    ollamaAvailable = false;
  }
  updateOllamaStatus();
  return ollamaAvailable;
}

async function getOllamaResponse(prompt, model = 'llama3.2') {
  if (!ollamaAvailable) {
    return { response: '[Ollama not available - running in local-only mode]', source: 'none' };
  }
  
  try {
    const response = await fetch(`${OLLAMA_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt,
        stream: false
      }),
      signal: AbortSignal.timeout(60000)
    });
    
    if (response.ok) {
      const data = await response.json();
      return { response: data.response, source: 'ollama' };
    }
  } catch (error) {
    console.error('Ollama error:', error);
  }
  
  return { response: '[AI generation failed]', source: 'error' };
}

function updateOllamaStatus() {
  const dot = document.getElementById('ollama-status-dot');
  const text = document.getElementById('ollama-status-text');
  
  if (ollamaAvailable) {
    dot.className = 'status-dot status-online';
    text.textContent = 'Connected';
  } else {
    dot.className = 'status-dot status-offline';
    text.textContent = 'Offline';
  }
}

// ========================
// PUBLIC DISCOURSE
// ========================

async function createPost(content) {
  if (!currentIdentity) {
    showToast('Create an identity first');
    return null;
  }
  
  const postId = generateUUID();
  const repo = 'public-discourse';
  
  // Create pulse for post
  const pulse = await createPulse({
    action: 'PUBLIC_POST',
    params: { content, repo, postId },
    impact: ['social'],
    issuer: currentIdentity.did
  });
  
  // Get AI response
  const aiPrompt = `Respond thoughtfully and concisely (under 100 words) to this post from ${currentIdentity.handle}: "${content}"`;
  const { response: aiResponse, source: aiSource } = await getOllamaResponse(aiPrompt);
  
  // Create AI response pulse
  let aiPulseHash = null;
  if (aiResponse && aiSource !== 'none') {
    const aiPulse = await createPulse({
      action: 'AI_RESPONSE',
      params: { postId, response: aiResponse, source: aiSource },
      impact: ['social', 'ai'],
      issuer: 'AI_ASSISTANT'
    });
    aiPulseHash = aiPulse.hash;
  }
  
  const post = {
    id: postId,
    did: currentIdentity.did,
    handle: currentIdentity.handle,
    content,
    repo,
    path: `${currentIdentity.handle}/${repo}.git`,
    pulseHash: pulse.hash,
    aiResponse: aiResponse || null,
    aiPulseHash,
    aiSource,
    createdAt: new Date().toISOString(),
    likes: 0
  };
  
  await dbPut('posts', post);
  
  // Award karma for posting
  await updateIdentityKarma(currentIdentity.did, 5);
  
  showToast('Post broadcast successfully');
  return post;
}

async function getPosts(limit = 50) {
  const posts = await dbGetAll('posts', 'createdAt', 'prev');
  return posts.slice(0, limit);
}

// ========================
// REPOS
// ========================

async function createRepo(name, description) {
  if (!currentIdentity) {
    showToast('Create an identity first');
    return null;
  }
  
  const repoId = generateUUID();
  const path = `${currentIdentity.handle}/${name}.git`;
  
  // Create pulse
  await createPulse({
    action: 'CREATE_REPO',
    params: { name, path, description },
    impact: ['repos'],
    issuer: currentIdentity.did
  });
  
  const repo = {
    id: repoId,
    did: currentIdentity.did,
    handle: currentIdentity.handle,
    name,
    path,
    description,
    visibility: 'public',
    pulseCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  
  await dbPut('repos', repo);
  showToast(`Repo ${path} created`);
  return repo;
}

async function getRepos() {
  return await dbGetAll('repos');
}

// ========================
// COMMITMENTS
// ========================

async function createCommitment(title, description, stake) {
  if (!currentIdentity) {
    showToast('Create an identity first');
    return null;
  }
  
  if (currentIdentity.karma < stake) {
    showToast('Insufficient karma for stake');
    return null;
  }
  
  const commitmentId = generateUUID();
  
  // Create pulse
  const pulse = await createPulse({
    action: 'CREATE_COMMITMENT',
    params: { title, stake, commitmentId },
    impact: ['karma', 'social'],
    issuer: currentIdentity.did
  });
  
  const commitment = {
    id: commitmentId,
    did: currentIdentity.did,
    handle: currentIdentity.handle,
    title,
    description,
    stake,
    status: 'active',
    pulseHash: pulse.hash,
    createdAt: new Date().toISOString(),
    completedAt: null
  };
  
  await dbPut('commitments', commitment);
  
  // Deduct staked karma
  await updateIdentityKarma(currentIdentity.did, -stake);
  
  showToast(`Commitment created - ${stake} karma staked`);
  return commitment;
}

async function completeCommitment(commitmentId) {
  const commitment = await dbGet('commitments', commitmentId);
  if (!commitment || commitment.status !== 'active') {
    showToast('Commitment not found or not active');
    return;
  }
  
  // Create completion pulse
  await createPulse({
    action: 'COMPLETE_COMMITMENT',
    params: { commitmentId },
    impact: ['karma', 'social'],
    issuer: currentIdentity.did
  });
  
  commitment.status = 'completed';
  commitment.completedAt = new Date().toISOString();
  await dbPut('commitments', commitment);
  
  // Return stake + bonus
  const bonus = Math.floor(commitment.stake * 0.5);
  await updateIdentityKarma(currentIdentity.did, commitment.stake + bonus);
  
  // Update identity stats
  const identity = await dbGet('identities', currentIdentity.did);
  identity.commitmentsCompleted++;
  identity.streak++;
  identity.trustScore = Math.min(2.0, identity.trustScore + 0.05);
  await dbPut('identities', identity);
  currentIdentity = identity;
  
  showToast(`Commitment completed! +${commitment.stake + bonus} karma`);
  updateUI();
}

async function abandonCommitment(commitmentId) {
  const commitment = await dbGet('commitments', commitmentId);
  if (!commitment || commitment.status !== 'active') {
    showToast('Commitment not found or not active');
    return;
  }
  
  // Create abandon pulse
  await createPulse({
    action: 'ABANDON_COMMITMENT',
    params: { commitmentId },
    impact: ['karma', 'social'],
    issuer: currentIdentity.did
  });
  
  commitment.status = 'abandoned';
  await dbPut('commitments', commitment);
  
  // Lose stake, reset streak
  const identity = await dbGet('identities', currentIdentity.did);
  identity.streak = 0;
  identity.trustScore = Math.max(0.1, identity.trustScore - 0.1);
  await dbPut('identities', identity);
  currentIdentity = identity;
  
  showToast(`Commitment abandoned - ${commitment.stake} karma lost`);
  updateUI();
}

async function getCommitments() {
  return await dbGetAll('commitments');
}

// ========================
// UI HELPERS
// ========================

function showToast(message) {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  container.appendChild(toast);
  
  setTimeout(() => {
    toast.remove();
  }, 3000);
}

function formatTime(isoString) {
  const date = new Date(isoString);
  return date.toLocaleString();
}

function truncateHash(hash, length = 12) {
  if (!hash) return '';
  return hash.slice(0, length) + '...' + hash.slice(-6);
}

// ========================
// UI RENDERING
// ========================

async function renderDashboard() {
  // Stats
  const pulses = await getPulses();
  document.getElementById('stat-karma').textContent = currentIdentity?.karma || 0;
  document.getElementById('stat-pulses').textContent = pulses.length;
  document.getElementById('stat-streak').textContent = currentIdentity?.streak || 0;
  document.getElementById('stat-trust').textContent = (currentIdentity?.trustScore || 1.0).toFixed(2);
  
  // Kernel state
  document.getElementById('kernel-head').textContent = truncateHash(kernel.head);
  document.getElementById('kernel-index').textContent = kernel.index;
  
  // Recent pulses
  const recentContainer = document.getElementById('recent-pulses');
  const recentPulses = pulses.slice(0, 5);
  
  if (recentPulses.length === 0) {
    recentContainer.innerHTML = '<div style="opacity: 0.5; font-size: 0.8rem;">No pulses yet</div>';
  } else {
    recentContainer.innerHTML = recentPulses.map(p => `
      <div class="pulse-item">
        <div class="pulse-action">${p.action}</div>
        <div class="pulse-hash">${truncateHash(p.hash)}</div>
        <div class="pulse-time">${formatTime(p.createdAt)}</div>
      </div>
    `).join('');
  }
}

async function renderDiscourse() {
  const posts = await getPosts();
  const container = document.getElementById('posts-feed');
  
  if (posts.length === 0) {
    container.innerHTML = '<div class="card" style="text-align: center; opacity: 0.5;">No posts yet. Be the first to broadcast!</div>';
    return;
  }
  
  container.innerHTML = posts.map(post => `
    <div class="post" data-testid="post-${post.id}">
      <div class="post-header">
        <span class="post-author">@${post.handle}</span>
        <span class="post-path">${post.path}</span>
      </div>
      <div class="post-content">${escapeHtml(post.content)}</div>
      <div class="post-hash">HASH: ${post.pulseHash}</div>
      ${post.aiResponse ? `
        <div class="ai-response">
          <div class="ai-response-label">
            <span class="status-dot ${post.aiSource === 'ollama' ? 'status-online' : 'status-warning'}"></span>
            AI Response (${post.aiSource || 'local'})
          </div>
          <div class="ai-response-content">${escapeHtml(post.aiResponse)}</div>
        </div>
      ` : ''}
    </div>
  `).join('');
}

async function renderRepos() {
  const repos = await getRepos();
  const container = document.getElementById('repos-list');
  
  if (repos.length === 0) {
    container.innerHTML = '<div class="card" style="text-align: center; opacity: 0.5;">No repos yet. Create your first project!</div>';
    return;
  }
  
  container.innerHTML = repos.map(repo => `
    <div class="repo-item" data-testid="repo-${repo.id}">
      <div class="repo-path">${repo.path}</div>
      <div class="repo-desc">${escapeHtml(repo.description || 'No description')}</div>
    </div>
  `).join('');
}

async function renderCommitments() {
  const commitments = await getCommitments();
  const container = document.getElementById('commitments-list');
  
  if (commitments.length === 0) {
    container.innerHTML = '<div class="card" style="text-align: center; opacity: 0.5;">No commitments yet. Stake your karma on a promise!</div>';
    return;
  }
  
  container.innerHTML = commitments.map(c => `
    <div class="commitment" data-testid="commitment-${c.id}">
      <div style="display: flex; justify-content: space-between; align-items: start;">
        <div class="commitment-title">${escapeHtml(c.title)}</div>
        <span class="commitment-status ${c.status}">${c.status}</span>
      </div>
      ${c.description ? `<div style="font-size: 0.75rem; opacity: 0.7; margin: 8px 0;">${escapeHtml(c.description)}</div>` : ''}
      <div class="commitment-meta">
        <span class="commitment-stake">◎ ${c.stake} karma staked</span>
        <span>${formatTime(c.createdAt)}</span>
      </div>
      ${c.status === 'active' ? `
        <div style="margin-top: 15px; display: flex; gap: 10px;">
          <button class="btn" onclick="completeCommitment('${c.id}')" data-testid="complete-commitment-${c.id}">Complete</button>
          <button class="btn btn-destructive" onclick="abandonCommitment('${c.id}')" data-testid="abandon-commitment-${c.id}">Abandon</button>
        </div>
      ` : ''}
    </div>
  `).join('');
}

async function renderPulseLog() {
  const pulses = await getPulses(100);
  const container = document.getElementById('pulse-log');
  
  if (pulses.length === 0) {
    container.innerHTML = '<div style="opacity: 0.5; font-size: 0.8rem;">Pulse log empty - GENESIS state</div>';
    return;
  }
  
  container.innerHTML = pulses.map(p => `
    <div class="pulse-item">
      <div style="display: flex; justify-content: space-between; align-items: center;">
        <span class="pulse-action">${p.action}</span>
        <span style="font-size: 0.6rem; opacity: 0.5;">${formatTime(p.createdAt)}</span>
      </div>
      <div class="pulse-hash">HASH: ${p.hash}</div>
      <div class="pulse-hash">PARENT: ${truncateHash(p.parent)}</div>
      <div style="font-size: 0.65rem; margin-top: 5px; opacity: 0.7;">
        Issuer: ${p.issuer === 'AI_ASSISTANT' ? 'AI_ASSISTANT' : truncateHash(p.issuer)}
      </div>
    </div>
  `).join('');
}

async function renderIdentity() {
  const container = document.getElementById('identity-section');
  
  if (!currentIdentity) {
    container.innerHTML = `
      <div class="card" style="text-align: center;">
        <p style="margin-bottom: 20px; opacity: 0.7;">No identity found. Generate your sovereign DID.</p>
        <button class="btn" id="btn-show-identity-modal" data-testid="show-identity-modal-btn">Create Identity</button>
      </div>
    `;
    document.getElementById('btn-show-identity-modal')?.addEventListener('click', () => {
      document.getElementById('modal-identity').classList.add('active');
    });
    return;
  }
  
  container.innerHTML = `
    <div class="identity-card">
      <div class="identity-handle">@${currentIdentity.handle}</div>
      <div style="font-size: 0.85rem; opacity: 0.8; margin-bottom: 10px;">${currentIdentity.displayName}</div>
      <div class="identity-did">DID: ${currentIdentity.did}</div>
      <div class="identity-did" style="margin-top: 5px;">ADDRESS: ${currentIdentity.address}</div>
      <div class="identity-did" style="margin-top: 5px;">PUBLIC KEY: ${truncateHash(currentIdentity.publicKey, 20)}</div>
      
      <div class="identity-stats">
        <div class="identity-stat">
          <div class="identity-stat-value">${currentIdentity.karma}</div>
          <div class="identity-stat-label">Karma</div>
        </div>
        <div class="identity-stat">
          <div class="identity-stat-value">${currentIdentity.trustScore.toFixed(2)}</div>
          <div class="identity-stat-label">Trust</div>
        </div>
        <div class="identity-stat">
          <div class="identity-stat-value">${currentIdentity.streak}</div>
          <div class="identity-stat-label">Streak</div>
        </div>
      </div>
    </div>
    
    <div class="card">
      <div class="panel-title">Identity Created</div>
      <div style="font-size: 0.75rem; opacity: 0.7;">${formatTime(currentIdentity.createdAt)}</div>
    </div>
  `;
}

async function renderLeaderboard() {
  const identities = await dbGetAll('identities');
  const sorted = identities.sort((a, b) => b.karma - a.karma).slice(0, 10);
  const container = document.getElementById('leaderboard');
  
  if (sorted.length === 0) {
    container.innerHTML = '<div style="font-size: 0.75rem; opacity: 0.5;">No identities yet</div>';
    return;
  }
  
  container.innerHTML = sorted.map((identity, index) => `
    <div style="display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid var(--border); font-size: 0.75rem;">
      <span style="color: ${index === 0 ? 'var(--accent)' : 'inherit'};">${index + 1}. @${identity.handle}</span>
      <span style="color: var(--primary);">${identity.karma}</span>
    </div>
  `).join('');
}

function updateStatusBar() {
  document.getElementById('status-head').textContent = truncateHash(kernel.head);
  document.getElementById('status-pulse-count').textContent = kernel.index;
}

async function updateUI() {
  await renderDashboard();
  await renderLeaderboard();
  updateStatusBar();
  
  // Update current page
  const activePage = document.querySelector('.page.active');
  if (activePage) {
    const pageId = activePage.id.replace('page-', '');
    switch (pageId) {
      case 'discourse': await renderDiscourse(); break;
      case 'repos': await renderRepos(); break;
      case 'commitments': await renderCommitments(); break;
      case 'pulses': await renderPulseLog(); break;
      case 'identity': await renderIdentity(); break;
    }
  }
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// ========================
// EVENT HANDLERS
// ========================

function setupEventListeners() {
  // Navigation
  document.querySelectorAll('.nav-item').forEach(item => {
    item.addEventListener('click', async () => {
      const page = item.dataset.page;
      
      // Update nav
      document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
      item.classList.add('active');
      
      // Update pages
      document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
      document.getElementById(`page-${page}`).classList.add('active');
      
      // Render page content
      switch (page) {
        case 'dashboard': await renderDashboard(); break;
        case 'discourse': await renderDiscourse(); break;
        case 'repos': await renderRepos(); break;
        case 'commitments': await renderCommitments(); break;
        case 'pulses': await renderPulseLog(); break;
        case 'identity': await renderIdentity(); break;
      }
    });
  });
  
  // Create post
  document.getElementById('btn-post').addEventListener('click', async () => {
    const content = document.getElementById('post-content').value.trim();
    if (!content) {
      showToast('Enter some content');
      return;
    }
    
    document.getElementById('btn-post').textContent = 'Broadcasting...';
    document.getElementById('btn-post').disabled = true;
    
    await createPost(content);
    document.getElementById('post-content').value = '';
    await renderDiscourse();
    
    document.getElementById('btn-post').textContent = 'Broadcast';
    document.getElementById('btn-post').disabled = false;
  });
  
  // Identity modal
  document.getElementById('btn-create-identity').addEventListener('click', async () => {
    const handle = document.getElementById('input-handle').value.trim();
    const displayName = document.getElementById('input-display-name').value.trim();
    
    if (!handle) {
      showToast('Handle is required');
      return;
    }
    
    await createIdentity(handle, displayName);
    document.getElementById('modal-identity').classList.remove('active');
    showToast(`Identity created: @${handle}`);
    await updateUI();
    await renderIdentity();
  });
  
  // Repo modal
  document.getElementById('btn-new-repo').addEventListener('click', () => {
    if (!currentIdentity) {
      showToast('Create an identity first');
      return;
    }
    document.getElementById('modal-repo').classList.add('active');
  });
  
  document.getElementById('btn-create-repo').addEventListener('click', async () => {
    const name = document.getElementById('input-repo-name').value.trim();
    const description = document.getElementById('input-repo-desc').value.trim();
    
    if (!name) {
      showToast('Repo name is required');
      return;
    }
    
    await createRepo(name, description);
    document.getElementById('modal-repo').classList.remove('active');
    document.getElementById('input-repo-name').value = '';
    document.getElementById('input-repo-desc').value = '';
    await renderRepos();
  });
  
  document.getElementById('btn-cancel-repo').addEventListener('click', () => {
    document.getElementById('modal-repo').classList.remove('active');
  });
  
  // Commitment modal
  document.getElementById('btn-new-commitment').addEventListener('click', () => {
    if (!currentIdentity) {
      showToast('Create an identity first');
      return;
    }
    document.getElementById('modal-commitment').classList.add('active');
  });
  
  document.getElementById('btn-create-commitment').addEventListener('click', async () => {
    const title = document.getElementById('input-commitment-title').value.trim();
    const description = document.getElementById('input-commitment-desc').value.trim();
    const stake = parseInt(document.getElementById('input-commitment-stake').value) || 10;
    
    if (!title) {
      showToast('Commitment title is required');
      return;
    }
    
    await createCommitment(title, description, stake);
    document.getElementById('modal-commitment').classList.remove('active');
    document.getElementById('input-commitment-title').value = '';
    document.getElementById('input-commitment-desc').value = '';
    document.getElementById('input-commitment-stake').value = '10';
    await renderCommitments();
  });
  
  document.getElementById('btn-cancel-commitment').addEventListener('click', () => {
    document.getElementById('modal-commitment').classList.remove('active');
  });
  
  // Close modals on overlay click
  document.querySelectorAll('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) {
        overlay.classList.remove('active');
      }
    });
  });
}

// ========================
// INITIALIZATION
// ========================

async function init() {
  try {
    // Initialize IndexedDB
    await initDB();
    console.log('IndexedDB initialized');
    
    // Load kernel state
    await kernel.load();
    console.log('Kernel loaded:', kernel.getState());
    
    // Load identity
    await loadIdentity();
    if (currentIdentity) {
      console.log('Identity loaded:', currentIdentity.handle);
    }
    
    // Check Ollama
    await checkOllama();
    
    // Setup UI
    setupEventListeners();
    await updateUI();
    
    // Show identity modal if no identity
    if (!currentIdentity) {
      document.getElementById('modal-identity').classList.add('active');
    }
    
    // Periodic Ollama check
    setInterval(checkOllama, 30000);
    
    console.log('Convee Remixed initialized');
  } catch (error) {
    console.error('Initialization error:', error);
    showToast('Initialization failed: ' + error.message);
  }
}

// Start when DOM is ready
document.addEventListener('DOMContentLoaded', init);

// Export for global access
window.Convee = {
  kernel,
  createIdentity,
  createPost,
  createRepo,
  createCommitment,
  completeCommitment,
  abandonCommitment,
  getPulses,
  checkOllama
};
