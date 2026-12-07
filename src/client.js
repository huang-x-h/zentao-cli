import axios from 'axios';
import fs from 'fs';
import os from 'os';
import path from 'path';

const CONFIG_DIR = path.join(os.homedir(), '.zentao-cli');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

var _host = process.env.ZENTAO_HOST || '';
var _cookie = '';

try {
  if (fs.existsSync(CONFIG_FILE)) {
    var config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
    _host = config.host || _host;
    _cookie = config.cookie || '';
  }
} catch (e) {}

function saveConfig() {
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ host: _host, cookie: _cookie }, null, 2));
}

var HOST_REQUIRED = '请先设置禅道地址：zentao-cli config set host http://your-zentao.com';
var LOGIN_PATH = '/user-login.html';

function safeJson(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}

function isLoginForm(html) {
  return typeof html === 'string' && /name=['"]account['"]/i.test(html);
}

function authExpiredError() {
  return new Error('登录已失效，请重新登录：zentao-cli login <账号> <密码>');
}

// 禅道未登录/会话失效时，接口仍返回 status=success，但 data 里是跳转到登录页的 locate
function isAuthExpired(payload) {
  return !!(payload && typeof payload.locate === 'string' && /user-login/.test(payload.locate));
}

async function api(module, method, params) {
  if (!_host) throw new Error(HOST_REQUIRED);
  if (!_cookie) throw new Error('请先登录：zentao-cli login <账号> <密码>');
  params = params || {};
  var url = new URL(_host + '/' + module + '-' + method + '.json');
  for (var k in params) { if (params[k] !== undefined && params[k] !== null && params[k] !== '') url.searchParams.set(k, params[k]); }
  var resp = await axios.get(url.toString(), { headers: { 'Cookie': _cookie }, timeout: 30000 });
  var data = resp.data;
  if (isLoginForm(data)) throw authExpiredError();
  if (!data || data.status !== 'success') throw new Error((data && data.message) || 'API Error');
  var payload = typeof data.data === 'string' ? safeJson(data.data) : data.data;
  if (isAuthExpired(payload)) throw authExpiredError();
  return payload;
}

// ZenTao 路由把列表的筛选、排序和分页放在 method 路径中，而非 query 参数。
async function listPages(module, routePrefix, options) {
  options = options || {};
  var limit = Math.max(0, parseInt(options.limit, 10) || 100);
  var pageSize = 20;
  var page = 1;
  var all = [];
  var total = null;
  while (all.length < limit) {
    var method = routePrefix(page, total, pageSize);
    var data = await api(module, method, {});
    var rows = data[options.collection] || {};
    var pageRows = Array.isArray(rows) ? rows : Object.values(rows);
    if (total === null) total = data.pager && Number(data.pager.recTotal);
    all = all.concat(pageRows);
    if (!pageRows.length || (total && all.length >= total) || pageRows.length < pageSize) break;
    page++;
  }
  return all.slice(0, total && total < limit ? total : limit);
}

// 禅道登录失败时同样返回 200 + Set-Cookie，所以必须再验证一次会话是否真的已登录
async function verifySession(cookie) {
  var headers = { 'Cookie': cookie };
  var opts = { headers: headers, timeout: 15000, validateStatus: function() { return true; }, transformResponse: [function(d) { return d; }] };
  var resp;
  try {
    resp = await axios.get(_host + '/api-getModel-user-refresh.json', opts);
  } catch (e) {
    return { ok: false, message: '会话校验请求失败：' + e.message };
  }
  var raw = resp.data;
  if (isLoginForm(raw)) return { ok: false, message: '账号或密码错误' };
  var body = typeof raw === 'string' ? safeJson(raw) : raw;
  var payload = body && typeof body.data === 'string' ? safeJson(body.data) : (body && body.data);
  if (isAuthExpired(payload) || isAuthExpired(body)) return { ok: false, message: '账号或密码错误' };

  // 校验接口不可用（老版本无此路由等）时，退回到登录页判断：已登录会被重定向到主页
  if (resp.status >= 400 || !body) {
    try {
      var page = await axios.get(_host + LOGIN_PATH, opts);
      if (isLoginForm(page.data)) return { ok: false, message: '账号或密码错误' };
    } catch (e) {
      return { ok: false, message: '会话校验请求失败：' + e.message };
    }
  }
  return { ok: true };
}

export default {
  get host() { return _host; },
  get cookie() { return _cookie; },
  setHost: function(host) { _host = host.replace(/\/$/, ''); saveConfig(); },
  setCookie: function(cookie) { _cookie = cookie; saveConfig(); },

  login: async function(account, password) {
    if (!_host) throw new Error(HOST_REQUIRED);
    var resp = await axios.post(
      _host + LOGIN_PATH,
      'account=' + encodeURIComponent(account) + '&password=' + encodeURIComponent(password),
      {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        maxRedirects: 0,
        validateStatus: function(s) { return s >= 200 && s < 400; },
        transformResponse: [function(d) { return d; }]
      }
    );
    var setCookie = resp.headers['set-cookie'];
    if (!setCookie || !setCookie.length) {
      return { success: false, message: '登录响应未返回会话 Cookie，请确认禅道地址是否正确：' + _host };
    }
    // 先看响应体里的失败提示，省一次请求
    var html = typeof resp.data === 'string' ? resp.data : '';
    if (/登录失败|用户名或密码|login\s*fail/i.test(html)) {
      return { success: false, message: '账号或密码错误' };
    }
    // 禅道登录失败时也会下发 Cookie，必须验证会话是否真的已登录
    var cookie = setCookie.map(function(c) { return c.split(';')[0]; }).join('; ');
    var session = await verifySession(cookie);
    if (!session.ok) return { success: false, message: session.message || '登录失败' };
    _cookie = cookie;
    saveConfig();
    return { success: true, host: _host };
  },

  listProducts: async function() {
    var data = await api('product', 'all');
    var products = data.products || {};
    return Object.keys(products).map(function(id) { return { id: id, name: products[id] }; });
  },

  listBuilds: async function(productId) {
    var data = await api('product', 'build-' + productId, {});
    var builds = data.builds || {};
    return Object.keys(builds).map(function(id) {
      var b = builds[id];
      return { id: b.id, name: b.name, product: b.product, date: b.date || '', creator: b.createdBy || '' };
    });
  },

  listReleases: async function(productId) {
    var data = await api('release', 'browse-' + productId, {});
    return data.releases || [];
  },

  listStories: async function(productId, options) {
    options = options || {};
    var data = await api('product', 'browse-' + productId, {});
    var stories = data.stories || {};
    var list = Object.keys(stories).map(function(key) {
      var s = stories[key];
      return { id: s.id, title: s.title, status: s.status, stage: s.stage, pri: s.pri, plan: (s.planTitle && typeof s.planTitle === 'object') ? Object.values(s.planTitle)[0] : (s.planTitle || ''), planId: s.plan || '', openedBy: s.openedBy || '' };
    });
    if (options.status) list = list.filter(function(s) { return s.status === options.status; });
    if (options.plan) list = list.filter(function(s) { return String(s.planId) === String(options.plan); });
    if (options.openedBy) list = list.filter(function(s) { return String(s.openedBy).toLowerCase() === String(options.openedBy).toLowerCase(); });
    return list.slice(0, Math.max(0, parseInt(options.limit, 10) || 100));
  },

  listStoriesByBuild: async function(buildId, options) {
    throw new Error('按 Build 查询需求尚未适配当前禅道 API；为避免返回未筛选的需求列表，请改用 stories <产品ID> 查询');
  },

  getStory: async function(storyId) {
    var data = await api('story', 'view-' + storyId, {});
    var s = data.story || {};
    return {
      id: s.id,
      title: s.title,
      status: s.status,
      stage: s.stage,
      pri: s.pri,
      type: s.type,
      plan: (s.planTitle && typeof s.planTitle === 'object') ? Object.values(s.planTitle)[0] : (s.planTitle || ''),
      openedBy: s.openedBy || '',
      openedDate: s.openedDate || '',
      assignedTo: s.assignedTo || '',
      lastEditedBy: s.lastEditedBy || '',
      lastEditedDate: s.lastEditedDate || '',
      version: s.version || '',
      spec: s.spec || '',
      verify: s.verify || ''
    };
  },

  listBugs: async function(productId, options) {
    options = options || {};
    var bugs = await listPages('bug', function(page, total, pageSize) {
      if (page === 1) return 'browse-' + productId;
      return 'browse-' + productId + '-0-all-0-id_desc-' + (total || 0) + '-' + pageSize + '-' + page;
    }, { collection: 'bugs', limit: options.limit });
    var list = bugs.map(function(b) {
      return { id: b.id, title: b.title, severity: b.severity || '', pri: b.pri || '', status: b.status || '', type: b.type || '', openedBy: b.openedBy || '', assignedTo: b.assignedTo || '', openedDate: b.openedDate ? b.openedDate.substring(0, 10) : '' };
    });
    if (options.status) list = list.filter(function(b) { return b.status === options.status; });
    if (options.severity) list = list.filter(function(b) { return String(b.severity) === String(options.severity); });
    if (options.type) list = list.filter(function(b) { return b.type === options.type; });
    return list;
  },

  listBugsByBuild: async function(buildId, options) {
    options = options || {};
    // ZenTao bug browse 接口要求产品 ID；仅给 build ID 时无法可靠确定产品，避免把 build ID 误当产品 ID。
    throw new Error('按 Build 查询 Bug 暂不可用：此禅道接口需要产品 ID，请使用 bugs -p <产品ID>，或提供产品 ID 后再查询');
  },

  getBug: async function(bugId) {
    var data = await api('bug', 'view-' + bugId, {});
    var b = data.bug || {};
    var products = data.products || {};
    var builds = data.builds || {};
    var users = data.users || {};
    var modulePath = Array.isArray(data.modulePath) ? data.modulePath : [];
    var moduleName = modulePath.length ? modulePath[modulePath.length - 1].name : '';
    var productObj = data.product || {};
    return {
      id: b.id,
      title: b.title,
      severity: b.severity || '',
      pri: b.pri || '',
      status: b.status || '',
      type: b.type || '',
      product: b.product || '',
      productName: products[b.product] || productObj.name || data.productName || '',
      build: b.openedBuild || '',
      buildName: builds[b.openedBuild] || '',
      resolvedBuild: b.resolvedBuild || '',
      plan: b.plan || '',
      planName: b.planName || '',
      story: b.story || '',
      storyTitle: b.storyTitle || '',
      project: b.project || '',
      projectName: b.projectName || '',
      task: b.task || '',
      taskName: b.taskName || '',
      module: b.module || '',
      moduleName: moduleName || '',
      branch: b.branch || '',
      branchName: data.branchName || '',
      openedBy: b.openedBy || '',
      openedByName: users[b.openedBy] || '',
      openedDate: b.openedDate || '',
      assignedTo: b.assignedTo || '',
      assignedToName: users[b.assignedTo] || '',
      deadline: b.deadline || '',
      resolvedBy: b.resolvedBy || '',
      resolvedByName: users[b.resolvedBy] || '',
      resolvedDate: b.resolvedDate || '',
      resolution: b.resolution || '',
      steps: b.steps || ''
    };
  },

  listProjects: async function() {
    var data = await api('project', 'index');
    return data.projects || [];
  },

  listTasks: async function(projectId, options) {
    options = options || {};
    var data = await api('project', 'task', { projectID: projectId });
    return data.tasks || [];
  },

  search: async function(keywords) {
    var data = await api('search', 'index', { words: keywords });
    return data.results || [];
  },

  getProductPlans: async function(productId) {
    var plans = await listPages('productplan', function(page, total, pageSize) {
      if (page === 1) return 'browse-' + productId;
      return 'browse-' + productId + '-0-all-id_desc-' + (total || 0) + '-' + pageSize + '-' + page;
    }, { collection: 'plans', limit: 1000 });
    return plans.map(function(p) {
      return { id: p.id, name: p.title || '', startDate: p.begin || '', endDate: p.end || '', stories: p.stories || 0 };
    });
  },

  getStoryTasks: async function(storyId) {
    var data = await api('story', 'tasks-' + storyId, {});
    return data.tasks || {};
  },

  api: api
};
