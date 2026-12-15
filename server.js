require('dotenv').config();
const express = require('express');
const path = require('path');
const axios = require('axios');
const crypto = require('crypto');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '7mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(express.static(__dirname));

// Persistent app records in Supabase. The secret key stays server-side.
const SUPABASE_TABLE = 'app_builder_apps';
function supabaseConfig() {
  const rawUrl = String(process.env.SUPABASE_URL || '').trim();
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!rawUrl || !key) throw new Error('Supabase is not configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY in Render.');
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error('SUPABASE_URL must be a valid Supabase project URL.'); }
  if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost') throw new Error('SUPABASE_URL must use HTTPS.');
  // Accept either the project root or a mistakenly pasted /rest/v1 endpoint.
  parsed.pathname = parsed.pathname.replace(/\/+$/, '').replace(/\/rest\/v1$/i, '');
  if (parsed.pathname === '/') parsed.pathname = '';
  parsed.search = '';
  parsed.hash = '';
  // Supabase project URLs must be rooted at the project origin. Never retain /rest/v1
  // or any pasted dashboard/API path; Auth endpoints are /auth/v1 and REST is /rest/v1.
  const url = parsed.origin;
  return { url, key, headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' } };
}
function encryptStoredToken(value) {
  if (!value) return '';
  const { key } = supabaseConfig();
  const secret = crypto.createHash('sha256').update(key).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join('.');
}
function decryptStoredToken(value) {
  if (!value) return '';
  const { key } = supabaseConfig();
  const [ivText, tagText, dataText] = value.split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', crypto.createHash('sha256').update(key).digest(), Buffer.from(ivText, 'base64'));
  decipher.setAuthTag(Buffer.from(tagText, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(dataText, 'base64')), decipher.final()]).toString('utf8');
}
function fromSupabase(row) {
  return { id: row.id, ownerId: row.owner_id, buildId: row.build_id, appName: row.app_name, packageName: row.package_name,
    config: row.config || {}, sourceRepoToken: decryptStoredToken(row.source_repo_token), createdAt: row.created_at };
}
function normalizeOwnerIds(ownerIds) {
  const values = Array.isArray(ownerIds) ? ownerIds : [ownerIds];
  return [...new Set(values.map(value => String(value || '').trim()).filter(value => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)))];
}
async function listOwnedApps(ownerIds) {
  const ids = normalizeOwnerIds(ownerIds);
  if (!ids.length) return [];
  const db = supabaseConfig();
  const allRows = [];
  const pageSize = 1000;
  // Read every page. Never silently hide older apps behind a fixed list limit.
  for (let offset = 0; offset < 100000; offset += pageSize) {
    const response = await axios.get(db.url + '/rest/v1/' + SUPABASE_TABLE, {
      headers: { ...db.headers, Range: offset + '-' + (offset + pageSize - 1), 'Range-Unit': 'items' },
      params: { select: '*', owner_id: 'in.(' + ids.join(',') + ')', order: 'created_at.desc', limit: pageSize },
      timeout: 20000
    });
    const rows = response.data || [];
    allRows.push(...rows);
    if (rows.length < pageSize) break;
  }
  return allRows.map(fromSupabase);
}
async function findOwnedApp(ownerIds, id) {
  const ids = normalizeOwnerIds(ownerIds);
  if (!ids.length) return null;
  const db = supabaseConfig();
  const response = await axios.get(db.url + '/rest/v1/' + SUPABASE_TABLE, {
    headers: db.headers, params: { select: '*', id: 'eq.' + id, owner_id: 'in.(' + ids.join(',') + ')', limit: 1 }, timeout: 15000
  });
  return response.data?.[0] ? fromSupabase(response.data[0]) : null;
}
async function saveOwnedApp(record) {
  const db = supabaseConfig();
  await axios.post(db.url + '/rest/v1/' + SUPABASE_TABLE, {
    id: record.id, owner_id: record.ownerId, build_id: record.buildId, app_name: record.appName,
    package_name: record.packageName, config: record.config, source_repo_token: encryptStoredToken(record.sourceRepoToken),
    created_at: record.createdAt
  }, { headers: { ...db.headers, Prefer: 'return=minimal' }, timeout: 15000 });
}
async function deleteOwnedApp(ownerIds, id) {
  const ids = normalizeOwnerIds(ownerIds);
  if (!ids.length) return;
  const db = supabaseConfig();
  await axios.delete(db.url + '/rest/v1/' + SUPABASE_TABLE, {
    headers: db.headers, params: { id: 'eq.' + id, owner_id: 'in.(' + ids.join(',') + ')' }, timeout: 15000
  });
}
function verifyLegacyMiAssistantBridgeToken(token) {
  const secret = String(process.env.BUILDER_AUTH_BRIDGE_SECRET || '');
  if (!secret) throw new Error('Legacy Builder bridge is not configured');
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Not a legacy bridge token');
  const expected = crypto.createHmac('sha256', secret).update(parts[0] + '.' + parts[1]).digest();
  const supplied = Buffer.from(parts[2], 'base64url');
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) throw new Error('Invalid legacy bridge signature');
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  if (claims.iss !== 'mi-assistant' || !claims.sub || !claims.email || claims.email_verified !== true ||
      !Number.isFinite(claims.exp) || claims.exp <= Math.floor(Date.now() / 1000)) throw new Error('Legacy bridge token expired or invalid');
  return claims;
}
async function resolveEmailOwnerIds(email, currentUserId) {
  const db = supabaseConfig();
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const ids = new Set(normalizeOwnerIds(currentUserId));
  if (!normalizedEmail) return [...ids];
  // Resolve every verified Supabase identity for this exact email. This keeps
  // older saved builds visible after an auth/account migration without moving
  // or deleting their original database rows.
  for (let page = 1; page <= 20; page++) {
    const response = await axios.get(db.url + '/auth/v1/admin/users', {
      headers: db.headers, params: { page, per_page: 1000 }, timeout: 15000
    });
    const users = response.data?.users || [];
    for (const user of users) {
      const userEmail = String(user.email || '').trim().toLowerCase();
      const verified = Boolean(user.email_confirmed_at || user.confirmed_at || user.app_metadata?.provider === 'google');
      if (user.id && userEmail === normalizedEmail && verified) ids.add(user.id);
    }
    if (users.length < 1000) break;
  }
  return [...ids];
}
async function resolveLegacyBridgeOwner(claims) {
  const db = supabaseConfig();
  const email = String(claims.email).trim().toLowerCase();
  for (let page = 1; page <= 20; page++) {
    const response = await axios.get(db.url + '/auth/v1/admin/users', {
      headers: db.headers, params: { page, per_page: 1000 }, timeout: 15000
    });
    const users = response.data?.users || [];
    const found = users.find(user => String(user.email || '').toLowerCase() === email);
    if (found) return { id: found.id, email: found.email || email, name: found.user_metadata?.full_name || claims.name || '' };
    if (users.length < 1000) break;
  }
  // Temporary compatibility for the old production app during staged rollout.
  const created = await axios.post(db.url + '/auth/v1/admin/users', {
    email, email_confirm: true, password: crypto.randomBytes(32).toString('hex'),
    user_metadata: { full_name: claims.name || email.split('@')[0], legacy_firebase_uid: claims.sub, provider: 'google' }
  }, { headers: db.headers, timeout: 15000 });
  if (!created.data?.id) throw new Error('Legacy account migration failed');
  return { id: created.data.id, email: created.data.email || email, name: claims.name || '' };
}
async function requireBuilderDevice(req, res, next) {
  try {
    const authorization = String(req.get('Authorization') || '');
    if (!authorization.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'MI Assistant Supabase sign-in required. Dobara login karein.' });
    }
    const accessToken = authorization.slice(7).trim();
    if (!accessToken || accessToken.length > 12000) {
      return res.status(401).json({ success: false, error: 'Login session invalid. MI Assistant se dobara open karein.' });
    }
    // Verify the actual Supabase access token against the same Supabase project.
    // The verified email resolves the set of Supabase UUIDs belonging to this identity.
    const db = supabaseConfig();
    try {
      const verified = await axios.get(db.url + '/auth/v1/user', {
        headers: { apikey: db.key, Authorization: 'Bearer ' + accessToken, Accept: 'application/json' },
        timeout: 10000
      });
      const user = verified.data;
      const email = String(user?.email || '').trim().toLowerCase();
      const emailVerified = Boolean(user?.email_confirmed_at || user?.confirmed_at || user?.app_metadata?.provider === 'google');
      if (!user?.id || user.aud !== 'authenticated' || !email || !emailVerified) {
        throw new Error('Supabase user token invalid or email is not verified');
      }
      req.builderId = user.id;
      req.builderUser = { uid: user.id, email, displayName: user.user_metadata?.full_name || user.user_metadata?.name || email.split('@')[0] };
      try {
        req.builderOwnerIds = await resolveEmailOwnerIds(email, user.id);
      } catch (identityLookupError) {
        console.warn('Email identity lookup fell back to current Supabase user:', String(identityLookupError.message || 'lookup failed').slice(0, 160));
        req.builderOwnerIds = [user.id];
      }
      return next();
    } catch (supabaseTokenError) {
      // Keep the existing production app working until its migration branch is promoted.
      // New MI Assistant sessions always take the direct Supabase-token path above.
      const claims = verifyLegacyMiAssistantBridgeToken(accessToken);
      const owner = await resolveLegacyBridgeOwner(claims);
      req.builderId = owner.id;
      req.builderUser = { uid: owner.id, email: String(owner.email || claims.email).trim().toLowerCase(), displayName: owner.name };
      try {
        req.builderOwnerIds = await resolveEmailOwnerIds(req.builderUser.email, owner.id);
      } catch (identityLookupError) {
        console.warn('Legacy email identity lookup fell back to resolved user:', String(identityLookupError.message || 'lookup failed').slice(0, 160));
        req.builderOwnerIds = [owner.id];
      }
      return next();
    }
  } catch (error) {
    console.warn('Builder Supabase identity verification failed:', String(error.response?.data?.msg || error.response?.data?.message || error.message || 'verification failed').slice(0, 180));
    return res.status(401).json({ success: false, error: 'Supabase account verify nahi hua. MI Assistant mein dobara sign in karein.' });
  }
}

app.get('/api/health', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const supabaseConfigured = Boolean(process.env.SUPABASE_URL && (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY));
  let supabaseDatabaseConnected = false;
  let supabaseError = null;
  if (supabaseConfigured) {
    try {
      const db = supabaseConfig();
      await axios.get(db.url + '/rest/v1/' + SUPABASE_TABLE, {
        headers: db.headers, params: { select: 'id', limit: 1 }, timeout: 8000
      });
      supabaseDatabaseConnected = true;
    } catch (error) {
      const body = error.response?.data || {};
      supabaseError = {
        status: error.response?.status || null,
        code: typeof body.code === 'string' ? body.code.slice(0, 40) : null,
        message: typeof body.message === 'string' ? body.message.slice(0, 240) : String(error.message || 'Connection failed').slice(0, 240),
        details: typeof body.details === 'string' ? body.details.slice(0, 240) : null,
        hint: typeof body.hint === 'string' ? body.hint.slice(0, 160) : null
      };
      console.error('Supabase health check failed:', JSON.stringify(supabaseError));
    }
  }
  res.json({
    ok: true,
    service: 'My App Builder',
    githubConfigured: Boolean(process.env.GITHUB_REPO && process.env.GITHUB_TOKEN),
    supabaseConfigured,
    supabaseDatabaseConnected,
    supabaseError,
    supabaseProjectRef: (() => { try { return new URL(process.env.SUPABASE_URL).hostname.split('.')[0]; } catch { return null; } })(),
    anonymousBuilderEnabled: false,
    node: process.version
  });
});


function decodeJwtPart(value) {
  return Buffer.from(value, 'base64url').toString('utf8');
}
async function verifyGitHubActionsOidc(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Invalid OIDC token');
  const header = JSON.parse(decodeJwtPart(parts[0]));
  const claims = JSON.parse(decodeJwtPart(parts[1]));
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Unsupported OIDC token');
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== 'https://token.actions.githubusercontent.com' ||
      !(claims.aud === 'my-app-builder-android-signing' ||
        (Array.isArray(claims.aud) && claims.aud.includes('my-app-builder-android-signing'))) ||
      !claims.exp || claims.exp < now || (claims.nbf && claims.nbf > now) ||
      claims.repository !== 'chandchand1514-blip/My-App-Builder' ||
      claims.ref !== 'refs/heads/main' ||
      claims.workflow_ref !== 'chandchand1514-blip/My-App-Builder/.github/workflows/build.yml@refs/heads/main') {
    throw new Error('OIDC claims do not match the trusted Android build workflow');
  }
  const keysResponse = await axios.get('https://token.actions.githubusercontent.com/.well-known/jwks', { timeout: 10000 });
  const jwk = (keysResponse.data.keys || []).find(item => item.kid === header.kid);
  if (!jwk) throw new Error('GitHub OIDC signing key not found');
  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const valid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(parts[0] + '.' + parts[1]),
    publicKey,
    Buffer.from(parts[2], 'base64url')
  );
  if (!valid) throw new Error('GitHub OIDC signature invalid');
  return claims;
}
app.get('/api/android-signing', async (req, res) => {
  res.set('Cache-Control', 'no-store, private');
  try {
    const auth = String(req.get('Authorization') || '');
    if (!auth.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'GitHub Actions identity required' });
    await verifyGitHubActionsOidc(auth.slice(7));
    const values = {
      ANDROID_KEYSTORE_BASE64: process.env.ANDROID_SIGNING_KEYSTORE_BASE64,
      ANDROID_KEYSTORE_PASSWORD: process.env.ANDROID_SIGNING_STORE_PASSWORD,
      ANDROID_KEY_ALIAS: process.env.ANDROID_SIGNING_KEY_ALIAS,
      ANDROID_KEY_PASSWORD: process.env.ANDROID_SIGNING_KEY_PASSWORD
    };
    if (Object.values(values).some(value => !value)) return res.status(503).json({ success: false, error: 'Persistent Android signing is not configured on the builder' });
    res.json({ success: true, signing: values });
  } catch (error) {
    console.warn('Android signing credential request rejected:', String(error.message || 'verification failed').slice(0, 160));
    res.status(403).json({ success: false, error: 'Trusted GitHub Actions identity verification failed' });
  }
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));


app.post('/api/upload-image', requireBuilderDevice, async (req, res) => {
  if (!process.env.GITHUB_REPO || !process.env.GITHUB_TOKEN) return res.status(503).json({success:false,error:'GitHub image storage configured nahi hai'});
  const {fileName,mimeType,data}=req.body||{};
  const types={'image/png':'png','image/jpeg':'jpg','image/webp':'webp'};
  if(!types[mimeType]||typeof data!=='string'||!data) return res.status(400).json({success:false,error:'PNG, JPG ya WebP image chunein'});
  const bytes=Buffer.from(data,'base64');
  if(!bytes.length||bytes.length>4*1024*1024) return res.status(413).json({success:false,error:'Image 4 MB se chhoti honi chahiye'});
  const name=String(fileName||'image').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,30)||'image';
  const assetPath='builder-assets/'+crypto.randomUUID()+'-'+name+'.'+types[mimeType];
  try{
    const response=await axios.put('https://api.github.com/repos/'+process.env.GITHUB_REPO+'/contents/'+assetPath,
      {message:'Upload app builder image asset',content:bytes.toString('base64')},
      {headers:{Authorization:'Bearer '+process.env.GITHUB_TOKEN,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'My-App-Builder'},timeout:30000});
    res.status(201).json({success:true,url:response.data.content.download_url});
  }catch(error){console.error('Builder image upload failed:', error.response?.status || 'network', String(error.response?.data?.message || error.response?.data?.errors?.[0]?.message || error.message || 'Unknown GitHub API error').slice(0, 200));res.status(502).json({success:false,error:'Image GitHub storage mein save nahi ho saki'});}
});

app.get('/api/releases', requireBuilderDevice, async (req, res) => {
  try {
    if (!process.env.GITHUB_REPO || !process.env.GITHUB_TOKEN) return res.status(503).json({ error: 'Release service is not configured' });
    const records = await listOwnedApps(req.builderOwnerIds || req.builderId);
    const headers = { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    const releases = await Promise.all(records.map(async record => {
      try {
        const response = await axios.get('https://api.github.com/repos/' + process.env.GITHUB_REPO + '/releases/tags/capacitor-' + record.buildId, { headers, timeout: 12000 });
        return { ...response.data, builderRecordId: record.id, body: response.data.body || '' };
      } catch (error) {
        if (error.response?.status === 404) return { id: record.id, tag_name: 'capacitor-' + record.buildId, name: record.appName + ' | ' + record.packageName, body: '<!-- MY_APP_BUILDER_CONFIG_START -->\n' + JSON.stringify(record.config) + '\n<!-- MY_APP_BUILDER_CONFIG_END -->', assets: [], published_at: record.createdAt, builderRecordId: record.id, buildPending: true };
        throw error;
      }
    }));
    res.set('Cache-Control', 'no-store');
    res.json(releases);
  } catch (error) {
    console.error('Release list failed:', error.response?.status || error.message);
    res.status(503).json({ error: 'GitHub se saved apps load nahi ho sake.' });
  }
});

app.get('/api/build-status/:buildId', requireBuilderDevice, async (req, res) => {
  const buildId = String(req.params.buildId || '');
  if (!/^build-[a-zA-Z0-9-]{8,80}$/.test(buildId)) {
    return res.status(400).json({ success: false, error: 'Invalid build ID' });
  }
  const owned = (await listOwnedApps(req.builderOwnerIds || req.builderId)).find(item => item.buildId === buildId);
    if (!owned) return res.status(404).json({ success:false, error:'Yeh build is browser se linked nahi hai.' });
  if (!process.env.GITHUB_REPO || !process.env.GITHUB_TOKEN) {
    return res.status(503).json({ success: false, error: 'GitHub build service configured nahi hai' });
  }
  const headers = {
    Authorization: 'Bearer ' + process.env.GITHUB_TOKEN,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'My-App-Builder'
  };
  try {
    const runsResponse = await axios.get(
      'https://api.github.com/repos/' + process.env.GITHUB_REPO + '/actions/runs',
      { headers, params: { event: 'repository_dispatch', per_page: 100 }, timeout: 15000 }
    );
    const runs = runsResponse.data.workflow_runs || [];
    const run = runs.find(item => String(item.display_title || item.name || '').includes(buildId));
    res.set('Cache-Control', 'no-store');
    if (!run) {
      return res.json({ success: true, buildId, status: 'queued', progress: 3, message: 'GitHub Actions queue mein build request dhoondh rahe hain…', steps: [] });
    }

    let jobs = [];
    try {
      const jobsResponse = await axios.get(
        'https://api.github.com/repos/' + process.env.GITHUB_REPO + '/actions/runs/' + run.id + '/jobs',
        { headers, params: { per_page: 100 }, timeout: 15000 }
      );
      jobs = jobsResponse.data.jobs || [];
    } catch (jobError) {
      console.error('Build job status lookup failed:', jobError.response?.status || jobError.message);
    }
    const steps = jobs.flatMap(job => (job.steps || []).map(step => ({
      name: step.name,
      status: step.status,
      conclusion: step.conclusion
    })));
    const activeStep = steps.find(step => step.status === 'in_progress') ||
      steps.find(step => step.status === 'queued');
    const failedStep = steps.find(step => step.conclusion === 'failure');
    const finished = run.status === 'completed';
    const successful = finished && run.conclusion === 'success';
    const failed = finished && !successful;
    let release = null;
    if (successful) {
      try {
        const rel = await axios.get(
          'https://api.github.com/repos/' + process.env.GITHUB_REPO + '/releases/tags/capacitor-' + buildId,
          { headers, timeout: 12000 }
        );
        const apk = (rel.data.assets || []).find(asset => asset.name.toLowerCase().endsWith('.apk'));
        const aab = (rel.data.assets || []).find(asset => asset.name.toLowerCase().endsWith('.aab'));
        release = {
          url: rel.data.html_url,
          apkUrl: apk ? apk.browser_download_url : null,
          apkName: apk ? apk.name : null,
          aabUrl: aab ? aab.browser_download_url : null,
          aabName: aab ? aab.name : null
        };
      } catch (releaseError) {
        console.error('Build release lookup failed:', releaseError.response?.status || releaseError.message);
      }
    }
    const totalSteps = Math.max(steps.length, 1);
    const completedSteps = steps.filter(step => step.status === 'completed').length;
    const progress = successful ? 100 : failed ? 100 : Math.min(95, Math.round((completedSteps / totalSteps) * 90) + (activeStep ? 5 : 0));
    res.json({
      success: true,
      buildId,
      runId: run.id,
      status: successful ? 'success' : failed ? 'failure' : run.status === 'queued' ? 'queued' : 'running',
      conclusion: run.conclusion,
      progress,
      message: successful
        ? (release?.apkUrl ? 'APK taiyar hai. Download kar sakte hain.' : 'Build successful hai; APK release link load ho raha hai.')
        : failed
          ? 'Build fail hua: ' + (failedStep?.name || run.conclusion || 'GitHub Actions error')
          : activeStep ? activeStep.name + ' chal raha hai…' : 'Android build queue mein hai…',
      currentStep: activeStep?.name || (successful ? 'Build complete' : failed ? 'Build failed' : 'Waiting for runner'),
      failedStep: failedStep?.name || null,
      steps,
      actionsUrl: run.html_url,
      release
    });
  } catch (error) {
    console.error('Build status lookup failed:', error.response?.status || error.message);
    res.status(502).json({ success: false, error: 'GitHub se build status nahi mil saka. Thodi der baad refresh karein.' });
  }
});

// Permanent account-scoped deletion: remove the Supabase record first so it
// can never reappear in Saved Apps. GitHub release cleanup is best-effort.
app.delete('/delete-app/:id', requireBuilderDevice, async (req, res) => {
  try {
    const ownerIds = req.builderOwnerIds || req.builderId;
    const owned = await findOwnedApp(ownerIds, req.params.id);
    if (!owned) return res.status(404).json({ success:false, error:'App nahi mila ya is account ka nahi hai.' });

    // The account record is the source of truth for Saved Apps.
    await deleteOwnedApp(ownerIds, owned.id);

    let releaseDeleted = false;
    let releaseCleanupWarning = '';
    if (process.env.GITHUB_REPO && process.env.GITHUB_TOKEN) {
      try {
        await axios.delete('https://api.github.com/repos/' + process.env.GITHUB_REPO + '/releases/tags/capacitor-' + owned.buildId, {
          headers: { Authorization:'Bearer ' + process.env.GITHUB_TOKEN, Accept:'application/vnd.github+json', 'X-GitHub-Api-Version':'2022-11-28' },
          timeout:15000
        });
        releaseDeleted = true;
      } catch (error) {
        if (error.response?.status === 404) releaseDeleted = true;
        else {
          releaseCleanupWarning = 'Saved Apps se record permanently delete ho gaya; GitHub release cleanup complete nahi ho saka.';
          console.warn('GitHub release cleanup failed after account record deletion:', error.response?.status || error.message);
        }
      }
    } else {
      releaseCleanupWarning = 'Saved Apps se record permanently delete ho gaya; GitHub release credentials configured nahi hain.';
    }
    res.json({ success:true, permanentlyDeleted:true, releaseDeleted, warning:releaseCleanupWarning });
  } catch (error) {
    console.error('Owned app delete failed:', error.response?.status || error.message);
    res.status(503).json({ success:false, error:'App delete nahi ho saka. Record delete confirm nahi hua.' });
  }
});

const buildAttempts = new Map();
const buildSources = new Map();
const BUILD_SOURCE_TTL_MS = 30 * 60 * 1000;
const BUILD_SOURCE_MAX_BYTES = 50 * 1024 * 1024;

function pruneBuildSources() {
  const now = Date.now();
  for (const [key, item] of buildSources) {
    if (item.expiresAt <= now) buildSources.delete(key);
  }
}

app.get('/api/build-source/:key', (req, res) => {
  const key = String(req.params.key || '');
  if (!/^[a-f0-9]{64}$/.test(key)) return res.status(404).end();
  pruneBuildSources();
  const item = buildSources.get(key);
  if (!item) return res.status(404).send('Build source expired or unavailable');
  res.set({
    'Content-Type': 'application/gzip',
    'Content-Length': String(item.buffer.length),
    'Cache-Control': 'no-store, private',
    'Content-Disposition': 'attachment; filename="source.tar.gz"'
  });
  res.send(item.buffer);
});
const buildFields = [
  'permCamera','permMicrophone','permLocation','permNotifications','permPhotos','permFiles','permBluetooth',
  'plugCamera','plugGeolocation','plugFilesystem','plugShare','plugDevice','plugNetwork','plugPreferences',
  'plugBrowser','plugLocalNotifications','plugStatusBar','plugSplash','plugHaptics','fullScreen'
];

function validHttps(value) {
  try { const u = new URL(value); return u.protocol === 'https:' && !!u.hostname; }
  catch { return false; }
}

async function buildHandler(req, res) {
  if (!req.builderId) return res.status(400).json({ success:false, error:'Browser ID missing.' });
  // Rate-limit per builder browser, not per IP. Vercel requests can share
  // proxy/IP addresses across unrelated users and should not block each other.
  const builderKey = req.builderId;
  const now = Date.now();
  const recent = (buildAttempts.get(builderKey) || []).filter(t => now - t < 60000);
  if (recent.length >= 4) return res.status(429).json({ success: false, error: 'Is Builder se bahut zyada build requests aayi hain. Ek minute baad try karein.' });
  recent.push(now);
  buildAttempts.set(builderKey, recent);

  if (!process.env.GITHUB_REPO || !process.env.GITHUB_TOKEN) {
    return res.status(503).json({ success: false, error: 'GitHub build service configured nahi hai' });
  }

  const p = req.body || {};
  const appName = String(p.appName || '').trim();
  const packageName = String(p.packageName || '').trim().toLowerCase();
  const appUrl = String(p.appUrl || '').trim();
  const sourceRepo = String(p.sourceRepo || '').trim();
  const sourceBranch = String(p.sourceBranch || 'main').trim();
  let sourceRepoToken = String(p.sourceRepoToken || '').trim();
  if (sourceRepoToken && (sourceRepoToken.length < 20 || sourceRepoToken.length > 500 || /\s/.test(sourceRepoToken))) {
    return res.status(400).json({ success: false, error: 'GitHub Access Token format sahi nahi hai' });
  }
  if (sourceRepoToken && !sourceRepo) {
    return res.status(400).json({ success: false, error: 'Token dene se pehle GitHub Source Repo bharein' });
  }
  if (sourceRepo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(sourceRepo)) return res.status(400).json({ success: false, error: 'GitHub Source Repo owner/repository format mein dein' });
  if (sourceBranch && !/^[A-Za-z0-9._\/-]{1,120}$/.test(sourceBranch)) return res.status(400).json({ success: false, error: 'GitHub source branch valid nahi hai' });
  if (!appName || appName.length > 40) return res.status(400).json({ success: false, error: 'App name 1 se 40 characters ka hona chahiye' });
  if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(packageName)) return res.status(400).json({ success: false, error: 'Package ID sahi format mein nahi hai' });
  if (!validHttps(appUrl)) return res.status(400).json({ success: false, error: 'Website URL valid HTTPS URL hona chahiye' });

  const callbackUrl = String(p.callbackUrl || '').trim();
  if (callbackUrl) {
    try {
      const u = new URL(callbackUrl);
      if (!u.protocol || !(u.hostname || u.pathname) || /\s/.test(callbackUrl)) throw new Error();
    } catch { return res.status(400).json({ success: false, error: 'Callback URL sahi nahi hai. Example: staffpro://auth/callback' }); }
  }
  const appLinkUrl = String(p.appLinkUrl || '').trim();
  if (appLinkUrl && !validHttps(appLinkUrl)) return res.status(400).json({ success: false, error: 'HTTPS App Link valid HTTPS URL hona chahiye' });
  const appIconUrl = String(p.appIconUrl || '').trim();
  const splashImageUrl = String(p.splashImageUrl || '').trim();
  if (appIconUrl && !validHttps(appIconUrl)) return res.status(400).json({ success: false, error: 'App icon image upload sahi nahi hai' });
  if (splashImageUrl && !validHttps(splashImageUrl)) return res.status(400).json({ success: false, error: 'Splash image upload sahi nahi hai' });

  const allowedCategories = new Set(['productivity','ai','business','education','finance','tools','social','communication','health','entertainment','lifestyle','shopping','travel','game','audio','video','image','news','maps']);
  const requestedCategory=String(p.appCategory||'productivity');
  const appCategory=allowedCategories.has(requestedCategory)&&requestedCategory!=='game'?requestedCategory:'productivity';
  const payload = {
    appName, packageName, appUrl, sourceRepo, sourceBranch, appCategory, callbackUrl, appLinkUrl, appIconUrl, splashImageUrl,
    versionName: String(p.versionName || '1.0.0').slice(0, 30),
    versionCode: Math.max(1, Math.min(2100000000, Number.parseInt(p.versionCode, 10) || 1)),
    orientation: ['default','portrait','landscape'].includes(p.orientation) ? p.orientation : 'default',
    buildType: p.buildType === 'both' ? 'both' : 'apk',
    themeColor: /^#[0-9a-fA-F]{6}$/.test(p.themeColor || '') ? p.themeColor : '#071a33',
    splashColor: /^#[0-9a-fA-F]{6}$/.test(p.splashColor || '') ? p.splashColor : '#071a33',
    splashDuration: [1500,2500,3000,4000].includes(Number(p.splashDuration)) ? Number(p.splashDuration) : 2500,
    splashImageSize: Math.max(10, Math.min(100, Number.parseInt(p.splashImageSize, 10) || 70)),
    splashImageX: Math.max(-50, Math.min(50, Number.parseInt(p.splashImageX, 10) || 0)),
    splashImageY: Math.max(-50, Math.min(50, Number.parseInt(p.splashImageY, 10) || 0)),
    splashImageFit: ['contain','cover','fill'].includes(String(p.splashImageFit || '').toLowerCase()) ? String(p.splashImageFit).toLowerCase() : 'contain',
    statusBar: p.statusBar === 'dark' ? 'dark' : 'light',
    buildId: /^build-[a-zA-Z0-9-]{8,80}$/.test(String(p.buildId || '')) ? String(p.buildId) : 'build-' + crypto.randomUUID()
  };
  for (const field of buildFields) payload[field] = p[field] === true;

  // GitHub repository_dispatch permits at most 10 top-level client_payload keys.
  // Keep buildId top-level for run tracking and nest all form settings under config.
  const buildId = payload.buildId;
  const config = { ...payload };
  delete config.buildId;
  const dispatchConfig = { ...config };
  // Supply the public MI Assistant Supabase client config only to its own APK build.
  if (sourceRepo === 'chandchand1514-blip/mi-assistant-app' && sourceBranch === 'supabase-unified-auth') {
    const miSupabaseUrl = String(process.env.MI_ASSISTANT_SUPABASE_URL || '').trim();
    const miSupabaseKey = String(process.env.MI_ASSISTANT_SUPABASE_PUBLISHABLE_KEY || '').trim();
    if (!miSupabaseUrl || !miSupabaseKey) {
      return res.status(503).json({ success:false, error:'MI Assistant APK ke Supabase build variables configured nahi hain.' });
    }
    dispatchConfig.miAssistantSupabaseUrl = miSupabaseUrl;
    dispatchConfig.miAssistantSupabasePublishableKey = miSupabaseKey;
  }
  const dispatchPayload = { buildId, config: dispatchConfig };

  let sourceArchiveKey = '';
  let buildRequestStage = 'source archive';
  try {
    if (sourceRepo) {
      const branch = sourceBranch || 'main';
      let archiveResponse;
      // A stale token may remain in a previously saved Builder form. Always
      // try the public codeload endpoint first so public repositories never
      // depend on a personal access token, even when an old token is present.
      if (sourceRepoToken) {
        const repoPath = sourceRepo.split('/').map(encodeURIComponent).join('/');
        const branchPath = branch.split('/').map(encodeURIComponent).join('/');
        const publicArchiveUrl = 'https://codeload.github.com/' + repoPath + '/tar.gz/refs/heads/' + branchPath;
        try {
          archiveResponse = await axios.get(publicArchiveUrl, {
            headers: { 'User-Agent': 'My-App-Builder' },
            responseType: 'arraybuffer',
            maxContentLength: BUILD_SOURCE_MAX_BYTES,
            maxBodyLength: BUILD_SOURCE_MAX_BYTES,
            timeout: 90000
          });
          sourceRepoToken = '';
        } catch (publicProbeError) {
          if (publicProbeError.response?.status !== 404) throw publicProbeError;
          // A 404 can mean a private repo; continue with the supplied token.
        }
      }
      if (sourceRepoToken) {
        // Private repositories require a user-supplied token. Use the GitHub API
        // so the token is sent only to GitHub and never enters the build payload.
        const sourceHeaders = {
          Authorization: 'Bearer ' + sourceRepoToken,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'My-App-Builder'
        };
        const repoApi = 'https://api.github.com/repos/' + sourceRepo;
        try {
          await axios.get(repoApi, { headers: sourceHeaders, timeout: 20000 });
        } catch (checkError) {
          const status = checkError.response?.status || 0;
          if (status === 404) throw new Error('GitHub repository not found or this token cannot access it. Check owner/repository and give the token access to this private repository with Contents: Read-only.');
          if (status === 401) throw new Error('GitHub token is invalid or expired. Create a new fine-grained token for this repository.');
          if (status === 403) throw new Error('GitHub denied this private-repository token. Check repository selection and Contents: Read-only permission.');
          throw checkError;
        }
        try {
          await axios.get(repoApi + '/branches/' + encodeURIComponent(branch), {
            headers: sourceHeaders, timeout: 20000
          });
        } catch (branchError) {
          if (branchError.response?.status === 404) {
            throw new Error('Repository is accessible, but branch "' + branch + '" was not found. Check the Source Branch field.');
          }
          throw branchError;
        }
        archiveResponse = await axios.get(repoApi + '/tarball/' + encodeURIComponent(branch), {
          headers: sourceHeaders,
          responseType: 'arraybuffer',
          maxContentLength: BUILD_SOURCE_MAX_BYTES,
          maxBodyLength: BUILD_SOURCE_MAX_BYTES,
          timeout: 90000
        });
      } else if (!archiveResponse) {
        // Public repositories must work without a personal access token.
        // Download from codeload.github.com directly to avoid unauthenticated
        // GitHub REST API rate limits being misreported as a token permission error.
        const repoPath = sourceRepo.split('/').map(encodeURIComponent).join('/');
        const branchPath = branch.split('/').map(encodeURIComponent).join('/');
        const archiveUrl = 'https://codeload.github.com/' + repoPath + '/tar.gz/refs/heads/' + branchPath;
        try {
          archiveResponse = await axios.get(archiveUrl, {
            headers: { 'User-Agent': 'My-App-Builder' },
            responseType: 'arraybuffer',
            maxContentLength: BUILD_SOURCE_MAX_BYTES,
            maxBodyLength: BUILD_SOURCE_MAX_BYTES,
            timeout: 90000
          });
        } catch (publicArchiveError) {
          if (publicArchiveError.response?.status === 404) {
            throw new Error('Public GitHub repository ya branch nahi mila. Repository ko Public rakhein aur Source Branch ka exact naam dein.');
          }
          throw publicArchiveError;
        }
      }
      const archive = Buffer.isBuffer(archiveResponse.data) ? archiveResponse.data : Buffer.from(archiveResponse.data);
      if (!archive.length || archive.length > BUILD_SOURCE_MAX_BYTES) {
        return res.status(413).json({ success: false, error: 'GitHub source archive 120 MB se badi hai' });
      }
      pruneBuildSources();
      sourceArchiveKey = crypto.randomBytes(32).toString('hex');
      buildSources.set(sourceArchiveKey, { buffer: archive, expiresAt: Date.now() + BUILD_SOURCE_TTL_MS });
      config.sourceArchiveUrl = (process.env.BUILDER_PUBLIC_URL || 'https://my-app-builder-82nd.onrender.com') + '/api/build-source/' + sourceArchiveKey;
    }

    buildRequestStage = 'GitHub Actions dispatch';
    await axios.post(
      `https://api.github.com/repos/${process.env.GITHUB_REPO}/dispatches`,
      { event_type: 'build-app', client_payload: dispatchPayload },
      { headers: {
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'My-App-Builder'
      }, timeout: 15000 }
    );
    const record = { id: crypto.randomUUID(), ownerId:req.builderId, buildId:payload.buildId, appName, packageName, config:payload, sourceRepoToken, createdAt:new Date().toISOString() };
    await saveOwnedApp(record);
    res.status(202).json({ success: true, buildId: payload.buildId, message: 'Build request GitHub Actions ko bhej di gayi hai' });
  } catch (error) {
    if (sourceArchiveKey) buildSources.delete(sourceArchiveKey);
    const githubStatus = error.response?.status || 0;
    const githubMessage = String(error.response?.data?.message || error.message || 'Unknown GitHub API error').slice(0, 240);
    console.error('GitHub build request failed:', JSON.stringify({ stage: buildRequestStage, status: githubStatus || null, code: error.code || null, message: String(error.message || 'Unknown error').slice(0, 240), sourceRepo: sourceRepo || null, sourceBranch: sourceBranch || null }));
    let hint = '';
    if (sourceRepo && (githubStatus === 401 || githubStatus === 403 || githubStatus === 404)) {
      hint = ' Private repository ke liye usi repository ka Contents: Read-only token dein; public repository ke liye token khaali chhod sakte hain.';
    } else if (githubStatus === 401 || githubStatus === 403) {
      hint = ' Builder ke GitHub Actions dispatch credentials check karein.';
    } else if (githubStatus === 404) {
      hint = ' Builder ka configured GitHub repository verify karein.';
    }
    res.status(502).json({
      success: false,
      error: (sourceRepo ? 'GitHub source access failed' : 'GitHub build request failed') + (githubStatus ? ' (' + githubStatus + ')' : '') + ': ' + githubMessage + hint
    });
  }
}

app.post(['/build', '/api/build', '/build-app'], requireBuilderDevice, buildHandler);

app.get('/api/apps', requireBuilderDevice, async (req,res) => {
  try {
    const records=await listOwnedApps(req.builderOwnerIds || req.builderId);
    res.set('Cache-Control','no-store');
    res.json(records.map(x=>({id:x.id,buildId:x.buildId,appName:x.appName,packageName:x.packageName,config:x.config,createdAt:x.createdAt,hasSavedSourceToken:Boolean(x.sourceRepoToken)})));
  } catch(error) {
    console.error('Supabase app list failed:', error.response?.status || error.message);
    res.status(503).json({success:false,error:'Supabase se saved apps load nahi ho sake. Database setup check karein.'});
  }
});
app.get('/api/apps/:id', requireBuilderDevice, async (req,res) => {
  try {
    const x=await findOwnedApp(req.builderOwnerIds || req.builderId,req.params.id);
    if(!x)return res.status(404).json({success:false,error:'App nahi mila.'});
    res.set('Cache-Control','no-store');
    res.json({success:true,app:{id:x.id,buildId:x.buildId,appName:x.appName,packageName:x.packageName,config:x.config,createdAt:x.createdAt},sourceRepoToken:x.sourceRepoToken||''});
  } catch(error) {
    console.error('Supabase app detail failed:', error.response?.status || error.message);
    res.status(503).json({success:false,error:'Supabase se app details load nahi ho sake.'});
  }
});
// Vercel detects this root Express entry point. Keep the local/Render listener for development.
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`My App Builder server listening on port ${PORT}`));
}

module.exports = app;
