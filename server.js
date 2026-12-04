require('dotenv').config();
const express = require('express');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const session = require('express-session');
const path = require('path');
const axios = require('axios');
const crypto = require('crypto');
const mongoose = require('mongoose');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '7mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(express.static(__dirname));

app.use(session({
  name: 'myappbuilder.sid',
  secret: process.env.SESSION_SECRET || process.env.GOOGLE_CLIENT_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 8 * 60 * 60 * 1000
  }
}));

app.use(passport.initialize());
app.use(passport.session());
passport.serializeUser((user, done) => done(null, user));
passport.deserializeUser((user, done) => done(null, user));

const appRecordSchema = new mongoose.Schema({
  ownerGoogleId: { type: String, required: true, index: true },
  buildId: { type: String, required: true, unique: true, index: true },
  appName: { type: String, required: true },
  packageName: { type: String, required: true },
  config: { type: mongoose.Schema.Types.Mixed, required: true },
  encryptedSourceToken: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now }
}, { versionKey: false });
const AppRecord = mongoose.models.AppRecord || mongoose.model('AppRecord', appRecordSchema);
let mongoConnectPromise = null;
async function ensureMongo() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not configured');
  if (mongoose.connection.readyState === 1) return;
  if (!mongoConnectPromise) mongoConnectPromise = mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000, maxPoolSize: 5, autoIndex: true }).catch(error => { mongoConnectPromise = null; throw error; });
  await mongoConnectPromise;
}
function tokenKey() {
  const secret = process.env.MONGODB_ENCRYPTION_KEY || process.env.SESSION_SECRET || process.env.GOOGLE_CLIENT_SECRET;
  if (!secret) throw new Error('A stable encryption secret is required');
  return crypto.createHash('sha256').update(secret).digest();
}
function encryptToken(value) {
  if (!value) return '';
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', tokenKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join('.');
}
function decryptToken(value) {
  if (!value) return '';
  const [iv, tag, data] = value.split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', tokenKey(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
}
function requireGoogleUser(req, res, next) {
  if (req.isAuthenticated?.() && req.user?.id) return next();
  return res.status(401).json({ success: false, error: 'Pehle Google account se sign in karein.' });
}

if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
  passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackURL: 'https://my-app-builder-82nd.onrender.com/auth/google/callback'
  }, (accessToken, refreshToken, profile, done) => {
    // Never put Google's access token in a deep link or browser URL.
    done(null, {
      id: profile.id,
      name: profile.displayName || '',
      email: profile.emails?.[0]?.value || ''
    });
  }));
}

app.get('/api/me', async (req, res) => { let connected=mongoose.connection.readyState===1; if(process.env.MONGODB_URI&&!connected){try{await ensureMongo();connected=true;}catch(error){console.error('MongoDB connection check failed:',error.message);}} res.set('Cache-Control','no-store'); res.json({ authenticated: Boolean(req.isAuthenticated?.() && req.user?.id), user: req.user ? { name:req.user.name, email:req.user.email } : null, mongoConfigured:Boolean(process.env.MONGODB_URI), mongoConnected:connected }); });

app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    service: 'My App Builder',
    githubConfigured: Boolean(process.env.GITHUB_REPO && process.env.GITHUB_TOKEN),
    googleLoginConfigured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    node: process.version
  });
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));


app.post('/api/upload-image', async (req, res) => {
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
  }catch(error){console.error('Builder image upload failed:',error.response?.status||error.message);res.status(502).json({success:false,error:'Image GitHub storage mein save nahi ho saki'});}
});

app.get('/api/releases', requireGoogleUser, async (req, res) => {
  try {
    if (!process.env.GITHUB_REPO || !process.env.GITHUB_TOKEN) return res.status(503).json({ error: 'Release service is not configured' });
    await ensureMongo();
    const records = await AppRecord.find({ ownerGoogleId: req.user.id }).sort({ createdAt: -1 }).limit(100).lean();
    const headers = { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    const releases = await Promise.all(records.map(async record => {
      try {
        const response = await axios.get('https://api.github.com/repos/' + process.env.GITHUB_REPO + '/releases/tags/capacitor-' + record.buildId, { headers, timeout: 12000 });
        return { ...response.data, builderRecordId: String(record._id), body: response.data.body || '' };
      } catch (error) {
        if (error.response?.status === 404) return { id: String(record._id), tag_name: 'capacitor-' + record.buildId, name: record.appName + ' | ' + record.packageName, body: '<!-- MY_APP_BUILDER_CONFIG_START -->\n' + JSON.stringify(record.config) + '\n<!-- MY_APP_BUILDER_CONFIG_END -->', assets: [], published_at: record.createdAt, builderRecordId: String(record._id), buildPending: true };
        throw error;
      }
    }));
    res.set('Cache-Control', 'no-store');
    res.json(releases);
  } catch (error) {
    console.error('Release list failed:', error.response?.status || error.message);
    res.status(503).json({ error: 'Saved apps load nahi ho sake. Database connection check karein.' });
  }
});

app.get('/api/build-status/:buildId', requireGoogleUser, async (req, res) => {
  const buildId = String(req.params.buildId || '');
  if (!/^build-[a-zA-Z0-9-]{8,80}$/.test(buildId)) {
    return res.status(400).json({ success: false, error: 'Invalid build ID' });
  }
  try {
    await ensureMongo();
    const owned = await AppRecord.findOne({ ownerGoogleId: req.user.id, buildId }).lean();
    if (!owned) return res.status(404).json({ success:false, error:'Yeh build aapke Google account se linked nahi hai.' });
  } catch (dbError) { return res.status(503).json({ success:false, error:'Database abhi available nahi hai.' }); }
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

// Deletion is scoped to the signed-in Google account's MongoDB record.
app.delete('/delete-app/:id', requireGoogleUser, async (req, res) => {
  try {
    await ensureMongo();
    const owned = await AppRecord.findOne({ _id: req.params.id, ownerGoogleId: req.user.id });
    if (!owned) return res.status(404).json({ success:false, error:'App nahi mila ya aapke account ka nahi hai.' });
    if (!process.env.GITHUB_REPO || !process.env.GITHUB_TOKEN) return res.status(503).json({ success:false, error:'GitHub delete service configured nahi hai.' });
    try {
      await axios.delete('https://api.github.com/repos/' + process.env.GITHUB_REPO + '/releases/tags/capacitor-' + owned.buildId, {
        headers: { Authorization:'Bearer ' + process.env.GITHUB_TOKEN, Accept:'application/vnd.github+json', 'X-GitHub-Api-Version':'2022-11-28' },
        timeout:15000
      });
    } catch (error) {
      if (error.response?.status !== 404) throw error;
    }
    await AppRecord.deleteOne({ _id: owned._id, ownerGoogleId: req.user.id });
    res.json({ success:true });
  } catch (error) {
    console.error('Owned app delete failed:', error.response?.status || error.message);
    res.status(503).json({ success:false, error:'App delete nahi ho saka.' });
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
  if (!req.isAuthenticated?.() || !req.user?.id) return res.status(401).json({ success:false, error:'Pehle Google account se sign in karein.' });
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const recent = (buildAttempts.get(ip) || []).filter(t => now - t < 60000);
  if (recent.length >= 4) return res.status(429).json({ success: false, error: 'Bahut zyada build requests. Ek minute baad try karein.' });
  recent.push(now);
  buildAttempts.set(ip, recent);

  if (!process.env.GITHUB_REPO || !process.env.GITHUB_TOKEN) {
    return res.status(503).json({ success: false, error: 'GitHub build service configured nahi hai' });
  }

  const p = req.body || {};
  const appName = String(p.appName || '').trim();
  const packageName = String(p.packageName || '').trim().toLowerCase();
  const appUrl = String(p.appUrl || '').trim();
  const sourceRepo = String(p.sourceRepo || '').trim();
  const sourceBranch = String(p.sourceBranch || 'main').trim();
  const sourceRepoToken = String(p.sourceRepoToken || '').trim();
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
    statusBar: p.statusBar === 'dark' ? 'dark' : 'light',
    buildId: /^build-[a-zA-Z0-9-]{8,80}$/.test(String(p.buildId || '')) ? String(p.buildId) : 'build-' + crypto.randomUUID()
  };
  for (const field of buildFields) payload[field] = p[field] === true;

  // GitHub repository_dispatch permits at most 10 top-level client_payload keys.
  // Keep buildId top-level for run tracking and nest all form settings under config.
  const buildId = payload.buildId;
  const config = { ...payload };
  delete config.buildId;
  const dispatchPayload = { buildId, config };

  let sourceArchiveKey = '';
  try {
    if (sourceRepo) {
      const sourceHeaders = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'My-App-Builder'
      };
      if (sourceRepoToken) sourceHeaders.Authorization = 'Bearer ' + sourceRepoToken;
      // Check repository visibility and branch access separately so GitHub's
      // private-repository 404 does not look like an unexplained archive failure.
      const repoApi = 'https://api.github.com/repos/' + sourceRepo;
      try {
        await axios.get(repoApi, { headers: sourceHeaders, timeout: 20000 });
      } catch (checkError) {
        const status = checkError.response?.status || 0;
        if (status === 404) throw new Error('GitHub repository not found or token cannot access it. Check owner/repository and grant this token access to that exact private repository with Contents: Read-only.');
        if (status === 401) throw new Error('GitHub token is invalid or expired. Create a new fine-grained token for this repository.');
        if (status === 403) throw new Error('GitHub denied access. Check token repository selection and Contents: Read-only permission.');
        throw checkError;
      }
      try {
        await axios.get(repoApi + '/branches/' + encodeURIComponent(sourceBranch || 'main'), {
          headers: sourceHeaders, timeout: 20000
        });
      } catch (branchError) {
        if (branchError.response?.status === 404) {
          throw new Error('Repository is accessible, but branch "' + sourceBranch + '" was not found. Check the Source Branch field (for example: main or google-only-login).');
        }
        throw branchError;
      }
      const archiveResponse = await axios.get(
        repoApi + '/tarball/' + encodeURIComponent(sourceBranch || 'main'),
        {
          headers: sourceHeaders,
          responseType: 'arraybuffer',
          maxContentLength: BUILD_SOURCE_MAX_BYTES,
          maxBodyLength: BUILD_SOURCE_MAX_BYTES,
          timeout: 90000
        }
      );
      const archive = Buffer.isBuffer(archiveResponse.data) ? archiveResponse.data : Buffer.from(archiveResponse.data);
      if (!archive.length || archive.length > BUILD_SOURCE_MAX_BYTES) {
        return res.status(413).json({ success: false, error: 'GitHub source archive 120 MB se badi hai' });
      }
      pruneBuildSources();
      sourceArchiveKey = crypto.randomBytes(32).toString('hex');
      buildSources.set(sourceArchiveKey, { buffer: archive, expiresAt: Date.now() + BUILD_SOURCE_TTL_MS });
      config.sourceArchiveUrl = (process.env.BUILDER_PUBLIC_URL || 'https://my-app-builder-82nd.onrender.com') + '/api/build-source/' + sourceArchiveKey;
    }

    await ensureMongo();
    const encryptedSourceToken = sourceRepoToken ? encryptToken(sourceRepoToken) : '';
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
    await AppRecord.create({ ownerGoogleId:req.user.id, buildId:payload.buildId, appName, packageName, config:payload, encryptedSourceToken });
    res.status(202).json({ success: true, buildId: payload.buildId, message: 'Build request GitHub Actions ko bhej di gayi hai' });
  } catch (error) {
    if (sourceArchiveKey) buildSources.delete(sourceArchiveKey);
    const githubStatus = error.response?.status || 0;
    const githubMessage = String(error.response?.data?.message || error.message || 'Unknown GitHub API error').slice(0, 240);
    console.error('GitHub build request failed:', githubStatus || 'network', sourceRepo ? 'source/dispatch request' : 'dispatch request');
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

app.post(['/build', '/api/build', '/build-app'], buildHandler);

app.get('/api/apps', requireGoogleUser, async (req,res) => {
  try { await ensureMongo(); const records=await AppRecord.find({ownerGoogleId:req.user.id}).sort({createdAt:-1}).limit(100).lean(); res.set('Cache-Control','no-store'); res.json(records.map(x=>({id:String(x._id),buildId:x.buildId,appName:x.appName,packageName:x.packageName,config:x.config,createdAt:x.createdAt,hasSavedSourceToken:Boolean(x.encryptedSourceToken)}))); }
  catch(error){ console.error('MongoDB app list failed:',error.message); res.status(503).json({success:false,error:'Database abhi available nahi hai.'}); }
});
app.get('/api/apps/:id', requireGoogleUser, async (req,res) => {
  try { await ensureMongo(); const x=await AppRecord.findOne({_id:req.params.id,ownerGoogleId:req.user.id}).lean(); if(!x)return res.status(404).json({success:false,error:'App nahi mila.'}); res.set('Cache-Control','no-store'); res.json({success:true,app:{id:String(x._id),buildId:x.buildId,appName:x.appName,packageName:x.packageName,config:x.config,createdAt:x.createdAt},sourceRepoToken:decryptToken(x.encryptedSourceToken)}); }
  catch(error){ console.error('MongoDB app detail failed:',error.message); res.status(503).json({success:false,error:'Saved app load nahi ho saka.'}); }
});
app.get('/auth/logout', (req, res, next) => {
  req.logout(error => {
    if (error) return next(error);
    req.session.destroy(() => res.redirect('/'));
  });
});

app.get('/auth/google', (req, res, next) => {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    return res.status(503).send('Google login is not configured for this Builder.');
  }
  passport.authenticate('google', { scope: ['profile', 'email'], prompt: 'select_account' })(req, res, next);
});

app.get('/auth/google/callback', (req, res, next) => {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) return res.redirect('/');
  passport.authenticate('google', { failureRedirect: '/?login=failed' })(req, res, () => {
    res.redirect('/?login=success');
  });
});

// Vercel detects this root Express entry point. Keep the local/Render listener for development.
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`My App Builder server listening on port ${PORT}`));
}

module.exports = app;
