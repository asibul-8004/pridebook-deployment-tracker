/**
 * Pridebook Version Tracker Server
 * Location: /home/asibul/Pridebook/deployment-tracker/server.js
 * Serves the single-page two-tab tracker app and provides live deployments API.
 * Supports .env configuration for port, source mode, and GitHub token.
 * Usage: node server.js [PORT]
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const deployService = require('./deploy-service');

const rootDir = __dirname;

// Native .env file loader (Zero external dependencies)
function loadEnv() {
  const envPath = path.join(rootDir, '.env');
  if (fs.existsSync(envPath)) {
    try {
      const content = fs.readFileSync(envPath, 'utf8');
      const lines = content.split('\n');
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx !== -1) {
          const key = line.slice(0, eqIdx).trim();
          let val = line.slice(eqIdx + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (['USERNAME', 'PASSWORD', 'AUTH_USERNAME', 'AUTH_PASSWORD'].includes(key) || process.env[key] === undefined) {
            process.env[key] = val;
          }
        }
      }
    } catch (err) {
      console.warn('Could not read .env file:', err.message);
    }
  }
}

loadEnv();

const PORT = parseInt(process.env.PORT, 10) || parseInt(process.argv[2], 10) || 3000;
const SOURCE_MODE = process.env.SOURCE_MODE || 'github';
const GITHUB_REPO = process.env.GITHUB_REPO || 'pride-erp-local/pride-erp-frontend';
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';

const htmlPath = path.join(rootDir, 'index.html');
const releaseHtmlPath = path.join(rootDir, 'release.html');
const jsonPath = path.join(rootDir, process.env.DEPLOYMENTS_FILE || 'deployments.json');
const frontendJsonPath = fs.existsSync(path.join(rootDir, '..', 'pride-erp-frontend', 'deployments.json'))
  ? path.join(rootDir, '..', 'pride-erp-frontend', 'deployments.json')
  : path.join(rootDir, 'pride-erp-frontend', 'deployments.json');

// Get active deployments.json path
function getJsonPath() {
  if (fs.existsSync(jsonPath)) return jsonPath;
  if (fs.existsSync(frontendJsonPath)) return frontendJsonPath;
  return jsonPath;
}

// Read deployments data safely from local disk
function readDeploymentsLocal() {
  const targetPath = getJsonPath();
  if (!fs.existsSync(targetPath)) {
    return {};
  }
  try {
    return JSON.parse(fs.readFileSync(targetPath, 'utf8'));
  } catch (err) {
    console.error('Failed to parse deployments.json:', err.message);
    return {};
  }
}

// Fetch deployments directly from GitHub API using server-side token
async function fetchDeploymentsGitHub() {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/deployments.json?ref=${GITHUB_BRANCH}`;
  const headers = {
    'User-Agent': 'Pridebook-Version-Tracker-Server',
    'Accept': 'application/vnd.github.v3.raw',
    'Cache-Control': 'no-cache'
  };
  if (GITHUB_TOKEN) {
    headers['Authorization'] = `token ${GITHUB_TOKEN.trim()}`;
  }

  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`GitHub API HTTP ${res.status}: ${res.statusText}`);
  }
  const result = await res.json();
  if (result && result.encoding === 'base64' && result.content) {
    const raw = Buffer.from(result.content, 'base64').toString('utf8');
    return JSON.parse(raw);
  }
  return result;
}

// Write deployments data safely
function writeDeployments(data) {
  try {
    const targetPath = getJsonPath();
    const formatted = JSON.stringify(data, null, 2) + '\n';
    fs.writeFileSync(targetPath, formatted, 'utf8');

    // If frontend folder exists, keep it in sync
    if (fs.existsSync(frontendJsonPath) && targetPath !== frontendJsonPath) {
      try {
        fs.writeFileSync(frontendJsonPath, formatted, 'utf8');
      } catch (e) {}
    }
  } catch (err) {
    console.warn('[Write Notice]: Read-only filesystem, skipped disk file write:', err.message);
  }
}

// Helper: Normalize structure
function normalizeData(data) {
  const normalized = {};
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === 'object') {
      if (value.current) {
        normalized[key] = value;
      } else {
        normalized[key] = {
          current: { ...value },
          previous: null,
          history: []
        };
      }
    }
  }
  return normalized;
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    // CORS Headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // GET /api/config - Expose safe environment info to frontend
    if (pathname === '/api/config' && req.method === 'GET') {
      try {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        res.end(JSON.stringify({
          port: PORT,
          sourceMode: Boolean(GITHUB_TOKEN && GITHUB_TOKEN.length > 5) ? 'github' : SOURCE_MODE,
          githubRepo: GITHUB_REPO,
          githubBranch: GITHUB_BRANCH,
          hasServerToken: Boolean(GITHUB_TOKEN && GITHUB_TOKEN.length > 5),
          dbType: db.getActiveDbType(),
          dbPath: db.DB_PATH
        }, null, 2));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // GET /api/db/deployments - Query database records (with optional sync & stack filters)
    // GET /api/deployments or /api/db/deployments
    if ((pathname === '/api/deployments' || pathname === '/api/db/deployments') && req.method === 'GET') {
      try {
        const forceSync = parsedUrl.searchParams.get('sync') === 'true' || parsedUrl.searchParams.get('sync') === '1';
        const clientFilter = parsedUrl.searchParams.get('client');

        // Internal synchronization: checks GitHub against DB, onboards new clients, updates DB, records history in DTL table
        const result = await db.getDeploymentsWithSync({ token: GITHUB_TOKEN, forceSync });
        let rows = result.data || [];

        if (clientFilter && clientFilter !== 'all') {
          rows = rows.filter(r => (r.client_name || '').toLowerCase() === clientFilter.toLowerCase());
        }

        // Fetch latest Git release versions (vX.Y.Z)
        const tagsData = await deployService.getReleaseTags(GITHUB_TOKEN, forceSync).catch(() => null);
        const latestGit = tagsData ? (tagsData.latest || { frontend: tagsData.frontend?.[0], backend: tagsData.backend?.[0] }) : null;

        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        res.end(JSON.stringify({
          success: true,
          db_type: result.db_type,
          source: result.source || 'workflow+stage-db',
          count: rows.length,
          deployable_count: rows.filter(r => r.is_deployable_to_client === 0).length,
          issue_count: rows.filter(r => r.is_deployable_to_client === 1).length,
          latest_git: latestGit,
          data: rows,
          history: result.history || [],
          stage_history: result.stage_history || [],
          synced_at: result.synced_at
        }, null, 2));
      } catch (err) {
        console.error('[API Error /api/deployments]:', err.message);
        res.writeHead(500, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        res.end(JSON.stringify({
          success: false,
          error: err.message
        }, null, 2));
      }
      return;
    }

    // GET /api/deployments/history or /api/db/history - Child Table (SA_DEPLOYMENT_TRACKER_DTL) history
    if ((pathname === '/api/deployments/history' || pathname === '/api/db/history') && req.method === 'GET') {
      try {
        const clientFilter = parsedUrl.searchParams.get('client');
        const history = await db.getDeploymentHistory(clientFilter);
        const cfLower = (clientFilter || 'all').toLowerCase();
        const historySource = cfLower === 'stage' ? 'database' : (cfLower === 'all' ? 'workflow+stage-db' : 'workflow');

        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        res.end(JSON.stringify({
          success: true,
          db_type: db.getActiveDbType(),
          source: historySource,
          count: history ? history.length : 0,
          data: history || []
        }, null, 2));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
      return;
    }

    // POST or GET /api/db/sync - Trigger explicit synchronization with GitHub into Database
    if ((pathname === '/api/db/sync' || pathname === '/api/sync') && (req.method === 'POST' || req.method === 'GET')) {
      try {
        const result = await db.getDeploymentsWithSync({ token: GITHUB_TOKEN, forceSync: true });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          message: `Synchronized with GitHub into ${result.db_type} successfully`,
          count: result.count,
          data: result.data,
          history: result.history
        }, null, 2));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
      return;
    }

    // POST /api/deployments/toggle-deployable - Update is_deployable_to_client flag (0 or 1)
    if ((pathname === '/api/deployments/toggle-deployable' || pathname === '/api/deployable') && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          const { 
            id, dtl_id, history_id, client_name, client, 
            is_deployable_to_client, is_deployable, is_backend_deployable, 
            stack_type, target_stack, stack 
          } = payload;

          const targetStack = (stack_type || target_stack || stack || (is_backend_deployable !== undefined ? 'backend' : 'frontend')).toLowerCase();
          const isBackend = targetStack === 'backend' || targetStack === 'b';

          const rawFlag = isBackend
            ? (is_backend_deployable !== undefined ? is_backend_deployable : (is_deployable !== undefined ? is_deployable : is_deployable_to_client))
            : (is_deployable_to_client !== undefined ? is_deployable_to_client : (is_deployable !== undefined ? is_deployable : 0));
          const flagVal = parseInt(rawFlag, 10) === 1 ? 1 : 0;
          const historyTarget = dtl_id || history_id;

          if (historyTarget) {
            const record = await db.updateHistoryDeployableFlag(historyTarget, flagVal, isBackend ? 'backend' : 'frontend');
            console.log(`[DB History Updated] DTL ID ${historyTarget} (${isBackend ? 'Backend' : 'Frontend'}): flag = ${flagVal}`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              success: true,
              table: 'SA_DEPLOYMENT_TRACKER_DTL',
              stack: isBackend ? 'backend' : 'frontend',
              message: flagVal === 0 
                ? `History ${isBackend ? 'Backend' : 'Frontend'} marked as Deployable (0)` 
                : `History ${isBackend ? 'Backend' : 'Frontend'} marked as Has Issue (1)`,
              record
            }));
            return;
          }

          const target = id || client_name || client;
          if (!target) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'dtl_id, id, or client_name required' }));
            return;
          }

          const record = await db.updateDeployableFlag(target, flagVal);
          console.log(`[DB Updated] ${record?.client_name || target}: is_deployable_to_client = ${flagVal} (${flagVal === 0 ? 'Deployable' : 'Has Issue'})`);

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            table: 'SA_DEPLOYMENT_TRACKER',
            message: flagVal === 0 ? 'Marked as Deployable (0)' : 'Marked as Has Issue / Not Deployable (1)',
            record
          }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON payload: ' + err.message }));
        }
      });
      return;
    }

    // GET /deployments.json - Always backed by Database
    if (pathname === '/deployments.json' && req.method === 'GET') {
      try {
        const forceSync = parsedUrl.searchParams.get('sync') === 'true';
        const result = await db.getDeploymentsWithSync({ token: GITHUB_TOKEN, forceSync });
        const format = parsedUrl.searchParams.get('format');

        if (format === 'db' || format === 'array') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          });
          res.end(JSON.stringify(result.data, null, 2));
          return;
        }

        const dict = {};
        for (const row of (result.data || [])) {
          dict[row.client_name] = {
            client: row.client_name,
            frontend_version: row.frontend_version,
            backend_version: row.backend_version,
            status: row.status,
            deployed_by: row.deployed_by,
            frontend_deployed_at: row.frontend_deployed_at,
            backend_deployed_at: row.backend_deployed_at,
            is_deployable_to_client: row.is_deployable_to_client,
            current: {
              version: row.frontend_version,
              status: row.status,
              deployed_by: row.deployed_by,
              last_deployed_at: row.frontend_deployed_at,
              run_id: row.frontend_run_id
            }
          };
        }
        dict._db_deployments = result.data;
        dict._db_history = result.history;
        dict._source = 'database';
        dict._db_type = result.db_type;

        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        res.end(JSON.stringify(dict, null, 2));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
      return;
    }

  // GET /api/deployments/:client
  if (pathname.startsWith('/api/deployments/') && req.method === 'GET') {
    const client = pathname.replace('/api/deployments/', '').trim();
    const data = readDeploymentsLocal();
    if (data[client]) {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      res.end(JSON.stringify(data[client], null, 2));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Client '${client}' not found` }));
    }
    return;
  }

  // POST /api/deployments - Record new deployment
  if ((pathname === '/api/deployments' || pathname === '/deployments') && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const { client, tag, actor = 'system', run_id = '', status = 'success' } = payload;

        if (!client || !tag) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'client and tag are required' }));
          return;
        }

        const data = readDeploymentsLocal();
        const record = {
          version: tag,
          status,
          last_deployed_at: new Date().toISOString(),
          deployed_by: actor,
          run_id: String(run_id)
        };

        if (client === 'stage') {
          if (!data.stage || typeof data.stage !== 'object' || !data.stage.current) {
            data.stage = { current: record, previous: null, history: [] };
          } else {
            if (data.stage.current.version && data.stage.current.version !== 'unknown') {
              data.stage.previous = { ...data.stage.current };
              if (!Array.isArray(data.stage.history)) data.stage.history = [];
              data.stage.history.unshift({ ...data.stage.current });
              if (data.stage.history.length > 50) {
                data.stage.history = data.stage.history.slice(0, 50);
              }
            }
            data.stage.current = record;
          }
        } else {
          data[client] = record;
        }

        writeDeployments(data);
        console.log(`[Deployment Recorded] ${client} -> ${tag} (${status}) by ${actor}`);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, client, data: data[client] }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON payload: ' + err.message }));
      }
    });
    return;
  }

  // GET /api/deploy/tags - Available release tags from both repos
  if (pathname === '/api/deploy/tags' && req.method === 'GET') {
    try {
      const forceRefresh = parsedUrl.searchParams.get('sync') === 'true' || parsedUrl.searchParams.get('sync') === '1';
      const tags = await deployService.getReleaseTags(GITHUB_TOKEN, forceRefresh);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      res.end(JSON.stringify({
        success: true,
        tags,
        latest: tags.latest || {
          frontend: tags.frontend?.[0] || 'v1.65.0',
          backend: tags.backend?.[0] || 'v2.47.3'
        }
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // POST /api/auth/login - Authenticate against USERNAME and PASSWORD env variables
  if (pathname === '/api/auth/login' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const isValid = deployService.verifyCredentials(payload.username, payload.password);
        if (isValid) {
          const token = deployService.generateAuthToken(payload.username);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': `pride_auth=${token}; Path=/; SameSite=Lax; Max-Age=3600`
          });
          res.end(JSON.stringify({
            success: true,
            token,
            username: payload.username,
            expiresIn: 3600,
            message: 'Authentication successful'
          }));
        } else {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Invalid username or password' }));
        }
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // GET /api/auth/verify - Verify authentication session
  if (pathname === '/api/auth/verify') {
    let token = '';
    const authHeader = req.headers.authorization || req.headers['x-pride-auth'] || '';
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (authHeader) {
      token = authHeader.trim();
    }

    if (!token && req.headers.cookie) {
      const match = req.headers.cookie.match(/pride_auth=([^;]+)/);
      if (match) token = match[1];
    }

    if (!token && parsedUrl.searchParams.get('token')) {
      token = parsedUrl.searchParams.get('token');
    }

    const verified = deployService.verifyAuthToken(token);
    if (verified && verified.valid) {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      res.end(JSON.stringify({
        success: true,
        authenticated: true,
        username: verified.username,
        expiresIn: verified.expiresIn
      }));
    } else {
      const isExpired = Boolean(verified && verified.expired);
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      res.end(JSON.stringify({
        success: false,
        authenticated: false,
        expired: isExpired,
        error: isExpired ? 'Session expired after 1 hour. Please log in again.' : 'Unauthorized or invalid token'
      }));
    }
    return;
  }

  // GET /api/deploy/validate - Validate client & version deployability
  if (pathname === '/api/deploy/validate' && req.method === 'GET') {
    try {
      const client = parsedUrl.searchParams.get('client') || '';
      const frontend_tag = parsedUrl.searchParams.get('frontend_tag') || '';
      const backend_tag = parsedUrl.searchParams.get('backend_tag') || '';
      const result = await deployService.checkDeployability({
        client,
        frontend_tag,
        backend_tag
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      res.end(JSON.stringify({ success: true, ...result }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // POST /api/deploy/cancel - Cancel active GitHub Actions workflow run
  if (pathname === '/api/deploy/cancel' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        let authToken = payload.authToken || payload.token || '';
        if (!authToken && req.headers.authorization) {
          const authH = req.headers.authorization;
          if (authH.startsWith('Bearer ')) authToken = authH.slice(7).trim();
          else authToken = authH.trim();
        }
        if (!authToken && req.headers.cookie) {
          const m = req.headers.cookie.match(/pride_auth=([^;]+)/);
          if (m) authToken = m[1];
        }

        const result = await deployService.cancelDeployRun({
          stack: payload.stack,
          run_id: payload.run_id,
          authToken,
          username: payload.username,
          password: payload.password,
          token: GITHUB_TOKEN
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        const status = err.statusCode || 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message, expired: Boolean(err.expired) }));
      }
    });
    return;
  }

  // POST /api/deploy/trigger - Release Deployment execution
  if (pathname === '/api/deploy/trigger' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        let authToken = payload.authToken || payload.token || '';
        if (!authToken && req.headers.authorization) {
          const authH = req.headers.authorization;
          if (authH.startsWith('Bearer ')) authToken = authH.slice(7).trim();
          else authToken = authH.trim();
        }
        if (!authToken && req.headers.cookie) {
          const m = req.headers.cookie.match(/pride_auth=([^;]+)/);
          if (m) authToken = m[1];
        }

        const result = await deployService.triggerReleaseDeploy({
          client: payload.client,
          frontend_tag: payload.frontend_tag,
          backend_tag: payload.backend_tag,
          username: payload.username,
          password: payload.password,
          authToken,
          token: GITHUB_TOKEN
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        const status = err.statusCode || 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message, expired: Boolean(err.expired) }));
      }
    });
    return;
  }

  // GET /api/deploy/status - Live deployment run status for dual cards
  if (pathname === '/api/deploy/status' && req.method === 'GET') {
    try {
      const client = parsedUrl.searchParams.get('client') || '';
      const frontend_tag = parsedUrl.searchParams.get('frontend_tag') || '';
      const backend_tag = parsedUrl.searchParams.get('backend_tag') || '';
      const status = await deployService.getDeployStatus({
        client,
        frontend_tag,
        backend_tag,
        token: GITHUB_TOKEN
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      res.end(JSON.stringify({ success: true, ...status }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // GET /api/deploy/recent - Recent release workflow runs
  if (pathname === '/api/deploy/recent' && req.method === 'GET') {
    try {
      const recent = await deployService.getRecentDeployments(GITHUB_TOKEN);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      res.end(JSON.stringify({ success: true, count: recent.length, data: recent }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // Serve Release Page
  if (pathname === '/release' || pathname === '/release.html') {
    if (fs.existsSync(releaseHtmlPath)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      res.end(fs.readFileSync(releaseHtmlPath, 'utf8'));
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('release.html not found');
    }
    return;
  }

  // Serve Single Page Application (HTML)
  if (pathname === '/' || pathname === '/index.html' || pathname === '/version-tracker' || pathname === '/version-tracker.html') {
    if (fs.existsSync(htmlPath)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      res.end(fs.readFileSync(htmlPath, 'utf8'));
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('index.html not found');
    }
    return;
  }

  // 404
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
  } catch (fatalErr) {
    console.error('[Server Fatal Error]:', fatalErr.message);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: fatalErr.message }));
    }
  }
});

// Auto-start listener when run directly (not imported as module)
if (require.main === module || !process.env.VERCEL) {
  server.listen(PORT, () => {
    console.log(`=======================================================`);
    console.log(`  Pridebook Version Tracker App`);
    console.log(`  Mode       : ${SOURCE_MODE.toUpperCase()}`);
    console.log(`  Database   : ${db.getActiveDbType()}`);
    console.log(`  Dashboard  : http://localhost:${PORT}`);
    console.log(`  Config API : http://localhost:${PORT}/api/config`);
    console.log(`  DB API     : http://localhost:${PORT}/api/db/deployments`);
    console.log(`  Deployments: http://localhost:${PORT}/deployments.json`);
    console.log(`=======================================================`);

    // Background sync from GitHub into DB table on server start
    db.syncDatabaseFromGitHub(GITHUB_TOKEN)
      .then(res => {
        const count = Array.isArray(res) ? res.length : (res && res.data ? res.data.length : 0);
        console.log(`[DB] Startup sync completed: ${count} records in ${db.getActiveDbType()}.`);
      })
      .catch(err => console.warn(`[DB] Startup sync warn: ${err.message}`));
  });
}

module.exports = server;
