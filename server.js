import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import fetch from "node-fetch";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import https from "https";
import { setupMediaRoutes } from "./media-manager.js";

// WebAccess Server 使用內部自簽憑證，略過 TLS 驗證
const insecureHttpsAgent = new https.Agent({ rejectUnauthorized: false });

// 配置常數
const CONFIG = {
  PORT: 3005,
  PROJECT_NAME: "YDDM",
  API_BASE: "https://192.168.1.230/WaWebService/Json",
  USERNAME: "admin",
  PASSWORD: "",
  POLL_INTERVAL: 5000,
  CACHE_DURATION: 0,
  MAX_HISTORY_ENTRIES: 1000,
  MAX_RETRIES: 2,
  TAG_RETRY_INTERVAL: 30 * 1000,        // 點位清單還沒抓到時，每 30 秒重試
  TAG_REFRESH_INTERVAL: 60 * 60 * 1000, // 抓到之後，每小時更新一次（反映新增／改名的點位）
  LOG_EVERY_N_FAILURES: 12,             // 持續失敗時，每 N 次才記一筆日誌
  ALARM_SUMMARY_LIMIT: 1000             // 每次向 WebAccess 查詢的警報筆數上限（GetAlarmSummary/{專案}/{start}/{count}）
};

const app = express();

app.use(express.json({ limit: '10mb' }));
app.use(express.static("public", {
  maxAge: '1d', // 靜態資源快取1天
  etag: true,
  setHeaders(res, filePath) {
    if (path.extname(filePath) === '.html') {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
    const mediaDirectory = path.join(__dirname, 'public', 'media');
    const relativeMediaPath = path.relative(mediaDirectory, filePath);
    if (relativeMediaPath !== '..' &&
        !relativeMediaPath.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relativeMediaPath)) {
      res.setHeader('Cache-Control', 'no-store');
    }
  }
}));

const http = createServer(app);
// 上傳大型影片可能超過預設的 5 分鐘請求逾時，放寬到 30 分鐘
http.requestTimeout = 30 * 60 * 1000;
const io = new Server(http);

// 獲取 __dirname（在 ESM 中需要特別處理）
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 構建API URL
const API_URL = `${CONFIG.API_BASE}/GetAlarmSummary/${encodeURIComponent(CONFIG.PROJECT_NAME)}/0/${CONFIG.ALARM_SUMMARY_LIMIT}`;
const TAG_LIST_URL = `${CONFIG.API_BASE}/TagList/${encodeURIComponent(CONFIG.PROJECT_NAME)}`;

// 應用狀態管理
const AppState = {
  lastAlarmStatus: {},
  alarmHistory: [],
  alarmMap: new Map(),
  lastApiCall: 0,
  cachedData: null,
  retryCount: 0,
  pollingTimer: null,
  webaccessConnected: null,
  webaccessDownSince: null, // WebAccess 開始斷線的時間（ISO 字串），連線正常時為 null
  webaccessErrorType: null, // 斷線原因：network（連不上）、auth（帳密錯誤）、response（回應錯誤，多半是專案名稱錯）
  lastWebaccessError: null,
  pollFailCount: 0,
  statusReady: false,       // 啟動後是否已從 WebAccess 拿到第一筆真實警報狀態
  lastAlarmCodes: [],       // 最近一次 WebAccess 回傳的觸發中點位代碼（點位清單更新時用來重算名稱）
  tagTimer: null,
  tagsLoadedFromApi: false,
  tagLoading: false,
  tagFailCount: 0
};

// WebAccess 有回應但內容不正確（例如專案名稱錯誤）
class WebAccessResponseError extends Error {}

function classifyWebaccessError(error) {
  if (error instanceof WebAccessResponseError) return 'response';
  if (/^HTTP 40[13]\b/.test(error.message)) return 'auth';
  return 'network';
}

// 送給前端的警報狀態；ready=false 代表伺服器剛啟動、還沒有真實資料，前端應維持原畫面
// 看板反應時間診斷：每次廣播警報狀態都給一個序號並記下送出時間；
// 看板收到後立刻回報（alarm-ack），用伺服器自己的時鐘算出「送出 → 看板開始處理」花多久
const ReactionDiagnostics = {
  seq: 0,
  sentAt: new Map(),   // seq → 送出時間
  acks: new Map(),     // `${socketId}:${seq}` → 毫秒
  records: [],         // 最近 50 筆
  nextSeq() {
    this.seq++;
    this.sentAt.set(this.seq, Date.now());
    if (this.sentAt.size > 200) this.sentAt.delete(this.sentAt.keys().next().value);
    return this.seq;
  }
};

function statusPayload() {
  return {
    seq: ReactionDiagnostics.seq,
    status: AppState.lastAlarmStatus,
    ready: AppState.statusReady,
    webaccessConnected: AppState.webaccessConnected,
    webaccessDownSince: AppState.webaccessDownSince,
    webaccessErrorType: AppState.webaccessErrorType
  };
}

// 關閉狀態管理
let isShuttingDown = false;

// 日誌工具類
class Logger {
  static info(message, data = null) {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] INFO: ${message}`, data ? JSON.stringify(data) : '');
  }

  static warn(message, data = null) {
    const timestamp = new Date().toISOString();
    console.warn(`[${timestamp}] WARN: ${message}`, data ? JSON.stringify(data) : '');
  }

  static error(message, error = null) {
    const timestamp = new Date().toISOString();
    console.error(`[${timestamp}] ERROR: ${message}`, error ? error.stack || error.message : '');
  }
}

// 錯誤處理中間件
function errorHandler(err, req, res, next) {
  Logger.error('伺服器錯誤', err);
  
  if (res.headersSent) {
    return next(err);
  }

  res.status(500).json({
    success: false,
    error: '內部伺服器錯誤',
    message: process.env.NODE_ENV === 'development' ? err.message : '請稍後再試'
  });
}

// 檔案工具類
class FileUtils {
  static async readFileAsync(filePath) {
    try {
      return await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      throw new Error(`讀取檔案失敗: ${error.message}`);
    }
  }

  static async writeFileAsync(filePath, data) {
    try {
      await fs.promises.writeFile(filePath, data, 'utf8');
    } catch (error) {
      throw new Error(`寫入檔案失敗: ${error.message}`);
    }
  }

  static fileExists(filePath) {
    try {
      return fs.existsSync(filePath);
    } catch {
      return false;
    }
  }
}

// 網路請求工具類
class NetworkUtils {
  static async fetchWithAuth(url, options = {}) {
    // admin 帳號密碼本身就是空字串，仍需送出 Basic Auth 標頭
    const authHeader = "Basic " + Buffer.from(`${CONFIG.USERNAME}:${CONFIG.PASSWORD}`).toString("base64");

    const fetchOptions = {
      ...options,
      timeout: options.timeout || 5000,
      // 用函式依照每次實際請求（含重導向後）的 protocol 動態選擇 agent
      agent: (parsedUrl) => parsedUrl.protocol === "https:" ? insecureHttpsAgent : undefined,
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
        ...options.headers
      }
    };

    let lastError;
    
    for (let i = 0; i < CONFIG.MAX_RETRIES; i++) {
      try {
        const response = await fetch(url, fetchOptions);
        
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        
        AppState.retryCount = 0; // 重置重試計數
        return response;
      } catch (error) {
        lastError = error;
        // 已知 WebAccess 斷線時不逐次記錄，改由 pollAlarmStatus 每 12 次記錄一筆摘要，避免日誌爆量
        if (AppState.webaccessConnected !== false) {
          Logger.warn(`網路請求重試 ${i + 1}/${CONFIG.MAX_RETRIES}`, { url, error: error.message });
        }
        
        if (i < CONFIG.MAX_RETRIES - 1) {
          // 指數退避
          await new Promise(resolve => setTimeout(resolve, Math.pow(2, i) * 1000));
        }
      }
    }
    
    AppState.retryCount++;
    throw lastError;
  }

  static async fetchWithCache(url, options = {}) {
    const now = Date.now();
    
    // 檢查快取
    if (AppState.cachedData && (now - AppState.lastApiCall) < CONFIG.CACHE_DURATION) {
      return { cached: true, data: AppState.cachedData };
    }
    
    const response = await this.fetchWithAuth(url, options);
    const data = await response.text();

    // 更新快取
    AppState.cachedData = data;
    AppState.lastApiCall = now;

    return { cached: false, data };
  }
}

// 警報管理類
class AlarmManager {
  // 從 WebAccess 抓點位清單；成功回傳 true
  static async createAlarmMapFromAPI() {
    try {
      const result = await NetworkUtils.fetchWithAuth(TAG_LIST_URL);
      const text = await result.text();

      let data;
      try {
        data = JSON.parse(text);
      } catch (err) {
        throw new WebAccessResponseError(`點位清單不是有效的 JSON（長度 ${text.length}）`);
      }

      if (data?.Result?.Ret !== 0 || !Array.isArray(data.Tags)) {
        throw new WebAccessResponseError(`點位清單回應錯誤（Ret=${data?.Result?.Ret}），請檢查專案名稱設定`);
      }

      const newMap = new Map();
      data.Tags.forEach(tag => newMap.set(tag.Name, tag.Description || tag.Name));
      const csvContent = data.Tags.map(tag => `${tag.Name},${tag.Description || tag.Name}`).join('\n');

      const alarmMapPath = path.join(__dirname, "public", "alarm_map.csv");
      const oldCsv = FileUtils.fileExists(alarmMapPath) ? await FileUtils.readFileAsync(alarmMapPath) : null;
      const changed = oldCsv !== csvContent;

      AppState.alarmMap = newMap;
      if (changed) {
        await FileUtils.writeFileAsync(alarmMapPath, csvContent);
        io.emit('alarm-map-updated');
        Logger.info("點位清單已更新", { entries: newMap.size });
        // 用新的點位名稱立刻重算目前的警報狀態，不必等下一輪查詢
        if (AppState.statusReady) AlarmManager.publishStatus();
      }

      if (!AppState.tagsLoadedFromApi || AppState.tagFailCount > 0) {
        Logger.info("已從 WebAccess 取得點位清單", { entries: newMap.size });
      }
      AppState.tagsLoadedFromApi = true;
      AppState.tagFailCount = 0;
      return true;
    } catch (error) {
      AppState.tagFailCount++;
      if (AppState.tagFailCount === 1 || AppState.tagFailCount % CONFIG.LOG_EVERY_N_FAILURES === 0) {
        Logger.warn("無法從 WebAccess 取得點位清單", { error: error.message, failCount: AppState.tagFailCount });
      }
      return false;
    }
  }

  static loadAlarmMapFromCsv() {
    const alarmMapPath = path.join(__dirname, "public", "alarm_map.csv");
    if (!FileUtils.fileExists(alarmMapPath)) {
      Logger.warn("沒有備用的 alarm_map.csv，點位清單會在 WebAccess 連上後自動取得");
      return;
    }
    try {
      const csvContent = fs.readFileSync(alarmMapPath, 'utf8');
      csvContent.split(/\r?\n/).forEach(line => {
        if (!line.trim()) return;
        const [code, name] = line.split(",");
        if (code && name) {
          AppState.alarmMap.set(code.trim(), name.trim());
        }
      });
      Logger.info("暫時使用備用 CSV 的點位清單", { entries: AppState.alarmMap.size });
    } catch (error) {
      Logger.error("載入備用 CSV 檔案失敗", error);
    }
  }

  // 啟動時載入點位清單；抓不到就先用備用 CSV，並持續重試
  static async initAlarmMap() {
    Logger.info("正在從 WebAccess 取得點位清單...");
    AppState.tagLoading = true;
    const ok = await this.createAlarmMapFromAPI();
    AppState.tagLoading = false;
    if (!ok && AppState.alarmMap.size === 0) {
      this.loadAlarmMapFromCsv();
    }
    this.scheduleTagRefresh();
  }

  // 立刻更新一次點位清單，完成後重新排定下一次
  static async runTagRefresh() {
    if (AppState.tagLoading || isShuttingDown) return;
    AppState.tagLoading = true;
    if (AppState.tagTimer) {
      clearTimeout(AppState.tagTimer);
      AppState.tagTimer = null;
    }
    try {
      await this.createAlarmMapFromAPI();
    } finally {
      AppState.tagLoading = false;
    }
    this.scheduleTagRefresh();
  }

  static scheduleTagRefresh() {
    if (isShuttingDown) return;
    if (AppState.tagTimer) clearTimeout(AppState.tagTimer);
    const delay = AppState.tagsLoadedFromApi ? CONFIG.TAG_REFRESH_INTERVAL : CONFIG.TAG_RETRY_INTERVAL;
    AppState.tagTimer = setTimeout(() => {
      AppState.tagTimer = null;
      this.runTagRefresh();
    }, delay);
  }

  static isStatusEqual(prevStatus, nextStatus) {
    const prevKeys = Object.keys(prevStatus);
    const nextKeys = Object.keys(nextStatus);
    if (prevKeys.length !== nextKeys.length) return false;
    return nextKeys.every(key => prevStatus[key] === nextStatus[key]);
  }

  static async pollAlarmStatus() {
    try {
      const result = await NetworkUtils.fetchWithCache(API_URL);
      
      if (result.cached) {
        Logger.info("使用快取的警報狀態");
      }

      let json;
      try {
        json = JSON.parse(result.data);
      } catch (err) {
        throw new WebAccessResponseError(`警報狀態不是有效的 JSON（長度 ${result.data.length}）`);
      }

      if (json?.Result?.Ret !== 0 || !Array.isArray(json.AlarmTagList)) {
        throw new WebAccessResponseError(`警報狀態回應錯誤（Ret=${json?.Result?.Ret}），請檢查專案名稱設定`);
      }

      if (AppState.webaccessConnected === false) {
        Logger.info("WebAccess API 連線已恢復", { failCount: AppState.pollFailCount });
      }
      AppState.pollFailCount = 0;
      // WebAccess 能回應了，但點位清單還沒抓到（例如開機時 WebAccess 還沒起來）→ 立刻抓，不等下一次重試
      if (!AppState.tagsLoadedFromApi) {
        this.runTagRefresh();
      }
      if (AppState.webaccessConnected !== true) {
        AppState.webaccessConnected = true;
        AppState.webaccessDownSince = null;
        AppState.webaccessErrorType = null;
        AppState.lastWebaccessError = null;
        io.emit('webaccess-status', { connected: true, downSince: null, errorType: null });
      }

      AppState.lastAlarmCodes = json.AlarmTagList.map(alarm => alarm.Name);
      // 回傳筆數達到上限，代表可能還有警報沒被取回
      if (json.AlarmTagList.length >= CONFIG.ALARM_SUMMARY_LIMIT && AppState.pollFailCount === 0) {
        const now = Date.now();
        if (!AppState.limitWarnedAt || now - AppState.limitWarnedAt > 60 * 60 * 1000) {
          AppState.limitWarnedAt = now;
          Logger.warn(`同時觸發的警報已達查詢上限 ${CONFIG.ALARM_SUMMARY_LIMIT} 筆，超過的部分不會顯示，請調高 ALARM_SUMMARY_LIMIT`);
        }
      }
      const firstReady = !AppState.statusReady;
      AppState.statusReady = true;
      // 啟動後第一筆真實狀態即使沒變也要送，前端才知道可以更新畫面
      this.publishStatus(firstReady);
    } catch (error) {
      const wasConnected = AppState.webaccessConnected;
      const previousType = AppState.webaccessErrorType;
      const errorType = classifyWebaccessError(error);
      AppState.webaccessConnected = false;
      AppState.webaccessErrorType = errorType;
      AppState.lastWebaccessError = error.message;
      AppState.pollFailCount++;

      if (wasConnected !== false || previousType !== errorType) {
        if (wasConnected !== false) AppState.webaccessDownSince = new Date().toISOString();
        Logger.error(`WebAccess 異常（${errorType}）：${error.message}`);
        io.emit('webaccess-status', {
          connected: false,
          error: error.message,
          errorType,
          downSince: AppState.webaccessDownSince
        });
      } else if (AppState.pollFailCount % CONFIG.LOG_EVERY_N_FAILURES === 0) {
        Logger.warn("WebAccess 仍異常", { errorType, error: error.message, failCount: AppState.pollFailCount });
      }
    }
  }

  // 依目前的點位清單，把觸發中的點位代碼轉成名稱並廣播（有變化才送，force=true 一定送）
  static publishStatus(force = false) {
    const newStatus = {};
    for (const code of AppState.lastAlarmCodes) {
      const name = AppState.alarmMap.get(code) || code;
      // 不管 AckStatus 狀態如何，都顯示為觸發狀態
      newStatus[name] = false; // false 表示警報觸發中，需要顯示
    }

    const changed = !this.isStatusEqual(AppState.lastAlarmStatus, newStatus);
    if (!changed && !force) return;

    if (changed) this.recordAlarmHistory(newStatus);
    AppState.lastAlarmStatus = newStatus;
    ReactionDiagnostics.nextSeq();
    io.emit('alarm-status-update', statusPayload());
    Logger.info("警報狀態已更新並廣播");
  }

  static addHistoryEntry(timestamp, name, isCleared) {
    const historyEntry = {
      timestamp,
      name,
      status: isCleared ? '已解除' : '觸發',
      isCleared
    };

    AppState.alarmHistory.unshift(historyEntry);

    if (AppState.alarmHistory.length > CONFIG.MAX_HISTORY_ENTRIES) {
      AppState.alarmHistory = AppState.alarmHistory.slice(0, CONFIG.MAX_HISTORY_ENTRIES);
    }

    Logger.info("記錄警報變化", historyEntry);
  }

  static recordAlarmHistory(newStatus) {
    const now = new Date().toISOString();
    
    for (const [name, isCleared] of Object.entries(newStatus)) {
      if (AppState.lastAlarmStatus[name] !== isCleared) {
        this.addHistoryEntry(now, name, isCleared);
      }
    }

    for (const [name, wasCleared] of Object.entries(AppState.lastAlarmStatus)) {
      if (!(name in newStatus) && wasCleared === false) {
        this.addHistoryEntry(now, name, true);
      }
    }
  }

  static scheduleNextPoll() {
    if (isShuttingDown) return;
    AppState.pollingTimer = setTimeout(async () => {
      AppState.pollingTimer = null;
      await this.pollAlarmStatus();
      this.scheduleNextPoll();
    }, CONFIG.POLL_INTERVAL);
  }

  static async startPolling() {
    Logger.info("警報輪詢已啟動", { interval: CONFIG.POLL_INTERVAL });
    await this.pollAlarmStatus();
    this.scheduleNextPoll();
  }
}

// 設定管理類
class SettingsManager {
  static getSettingsPath() {
    return path.join(__dirname, "public", "alarm_settings.json");
  }

  static async loadSettings() {
    const settingsPath = this.getSettingsPath();
    
    if (!FileUtils.fileExists(settingsPath)) {
      return { selectedAlarms: [] };
    }

    try {
      const content = await FileUtils.readFileAsync(settingsPath);
      return JSON.parse(content);
    } catch (error) {
      Logger.error("載入設定檔案失敗", error);
      return { selectedAlarms: [] };
    }
  }

  static async saveSettings(settings) {
    const settingsPath = this.getSettingsPath();
    
    try {
      await FileUtils.writeFileAsync(settingsPath, JSON.stringify(settings, null, 2));
      Logger.info("設定已保存", { selectedAlarms: settings.selectedAlarms?.length || 0 });
      return true;
    } catch (error) {
      Logger.error("保存設定失敗", error);
      return false;
    }
  }
}

// API 路由設定
function setupRoutes() {
  // 提供警報狀態 API（帶快取頭）
  app.get('/api/alarm-status', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.json(statusPayload());
  });

  // 輪播媒體：清單、上傳、刪除、排序（見 media-manager.js）
  let mediaNotifyTimer = null;
  setupMediaRoutes(app, {
    mediaDirectory: path.join(__dirname, 'public', 'media'),
    // 連續上傳多個檔案時合併成一次通知，看板才不會一直重新開始輪播
    onChange: () => {
      clearTimeout(mediaNotifyTimer);
      mediaNotifyTimer = setTimeout(() => io.emit('media-updated'), 1000);
    },
    // 播放速度改了：看板從下一個畫面開始套用，不必重新開始輪播
    onSettingsChange: settings => io.emit('carousel-settings-updated', settings),
    logger: Logger
  });

  // 看板反應時間診斷
  app.get('/api/diagnostics', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.json({ records: ReactionDiagnostics.records });
  });
  app.get('/diagnostics', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(path.join(__dirname, 'public', 'diagnostics.html'));
  });

  // 輪播媒體管理頁（與看板頁分開）
  app.get('/manage', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(path.join(__dirname, 'public', 'manage.html'));
  });

  app.use('/vendor/pdfjs', express.static(path.join(__dirname, 'node_modules', 'pdfjs-dist', 'build')));

  // 取得警報設定
  app.get('/api/alarm-settings', async (req, res) => {
    try {
      const settings = await SettingsManager.loadSettings();
      res.json(settings);
    } catch (error) {
      Logger.error('取得設定失敗', error);
      res.status(500).json({ success: false, error: '無法載入設定' });
    }
  });

  // 保存警報設定
  app.post('/api/alarm-settings', async (req, res) => {
    try {
      const { selectedAlarms } = req.body;
      
      if (!Array.isArray(selectedAlarms)) {
        return res.status(400).json({ 
          success: false, 
          error: 'selectedAlarms 必須是陣列' 
        });
      }

      const settings = { selectedAlarms };
      const success = await SettingsManager.saveSettings(settings);
      
      if (success) {
        // 廣播設定更新給所有連接的客戶端
        io.emit('settings-updated', settings);
        Logger.info("設定已更新並廣播給所有客戶端");
        
        res.json({ success: true });
      } else {
        res.status(500).json({ success: false, error: '保存設定失敗' });
      }
    } catch (error) {
      Logger.error('保存設定失敗', error);
      res.status(500).json({ success: false, error: '內部伺服器錯誤' });
    }
  });

  // 取得警報歷史
  app.get('/api/alarm-history', (req, res) => {
    const limit = parseInt(req.query.limit) || 100;
    const history = AppState.alarmHistory.slice(0, limit);
    res.json({ history });
  });

  // 取得專案資訊
  app.get('/api/project-info', (req, res) => {
    res.json({
      projectName: CONFIG.PROJECT_NAME,
      alarmCount: AppState.alarmMap.size,
      timestamp: new Date().toISOString()
    });
  });

  // 提供警報映射 CSV 檔案（防快取）
  app.get('/alarm_map.csv', (req, res) => {
    const csvPath = path.join(__dirname, 'public', 'alarm_map.csv');
    
    // 設置防快取 headers
    res.set({
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0'
    });
    
    // 還沒取得點位清單（全新安裝且 WebAccess 尚未連上）→ 回傳空清單，不當作錯誤
    if (!FileUtils.fileExists(csvPath)) {
      return res.type('text/csv; charset=utf-8').send('');
    }

    res.sendFile(csvPath, (err) => {
      if (err) {
        Logger.error('發送 CSV 檔案失敗:', err);
        res.status(404).send('CSV 檔案不存在');
      }
    });
  });

  // 健康檢查端點
  app.get('/api/health', (req, res) => {
    res.json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      alarmMapSize: AppState.alarmMap.size,
      historyEntries: AppState.alarmHistory.length,
      retryCount: AppState.retryCount,
      webaccessConnected: AppState.webaccessConnected,
      webaccessErrorType: AppState.webaccessErrorType,
      lastWebaccessError: AppState.lastWebaccessError,
      statusReady: AppState.statusReady,
      tagsLoadedFromApi: AppState.tagsLoadedFromApi
    });
  });
}

// Socket.IO 連接處理
function setupSocketIO() {
  io.on('connection', (socket) => {
    // 如果正在關閉，拒絕新連接
    if (isShuttingDown) {
      Logger.warn('伺服器正在關閉，拒絕新連接', { socketId: socket.id });
      socket.disconnect(true);
      return;
    }
    
    Logger.info('客戶端已連接', { socketId: socket.id });
    
    // 發送當前警報狀態給新連接的客戶端
    socket.emit('alarm-status-update', statusPayload());

    // 看板反應時間診斷（只記錄，不影響顯示）
    socket.on('alarm-ack', (data) => {
      const sent = ReactionDiagnostics.sentAt.get(Number(data?.seq));
      if (!sent) return;
      ReactionDiagnostics.acks.set(`${socket.id}:${data.seq}`, Date.now() - sent);
      if (ReactionDiagnostics.acks.size > 500) ReactionDiagnostics.acks.delete(ReactionDiagnostics.acks.keys().next().value);
    });

    socket.on('client-timing', (data) => {
      if (!data || typeof data !== 'object') return;
      const num = value => (Number.isFinite(Number(value)) ? Math.round(Number(value)) : null);
      const text = (value, max = 120) => (typeof value === 'string' ? value.slice(0, max) : null);
      const userAgent = String(socket.handshake.headers['user-agent'] || '');
      const record = {
        time: new Date().toISOString(),
        ip: String(socket.handshake.address || '').replace('::ffff:', ''),
        device: /BrightSign/i.test(userAgent) ? 'BrightSign' : (text(data.device, 60) || '瀏覽器'),
        userAgent: userAgent.slice(0, 200),
        transport: socket.conn?.transport?.name || null,
        source: text(data.source, 20),
        alarm: text(data.alarm),
        serverToClientMs: ReactionDiagnostics.acks.get(`${socket.id}:${data.seq}`) ?? null,
        handleToPaintMs: num(data.handleToPaintMs),
        imageMs: num(data.imageMs),
        imageDownloadMs: num(data.imageDownloadMs),
        imageDecodeMs: num(data.imageDecodeMs),
        imageKB: num(data.imageKB),
        imageSize: text(data.imageSize, 30),
        imageAttempts: num(data.imageAttempts),
        maxLagBeforeMs: num(data.maxLagBeforeMs),
        maxLagAfterMs: num(data.maxLagAfterMs),
        carousel: text(data.carousel, 20),
        screen: text(data.screen, 30)
      };
      ReactionDiagnostics.records.unshift(record);
      ReactionDiagnostics.records.length = Math.min(ReactionDiagnostics.records.length, 50);
      Logger.info('看板反應時間', record);
    });
    
    socket.on('disconnect', () => {
      Logger.info('客戶端已斷線', { socketId: socket.id });
    });
  });
}

// 應用程式初始化
async function initializeApp() {
  try {
    Logger.info("伺服器初始化開始...");
    
    // 先啟動本機服務，讓健康檢查與頁面不受 WebAccess API 逾時影響
    setupRoutes();
    setupSocketIO();
    app.use(errorHandler);
    
    http.listen(CONFIG.PORT, '0.0.0.0', () => {
      Logger.info(`伺服器已啟動：http://localhost:${CONFIG.PORT}`);
      Logger.info(`其他電腦可以透過您的 IP 位址訪問：http://[您的IP]:${CONFIG.PORT}`);
    });

    // WebAccess 資料載入改為背景執行，失敗不阻擋主服務
    // 先嘗試取得點位清單再開始輪詢，避免第一筆警報狀態因為還沒有點位名稱而對不上
    AlarmManager.initAlarmMap()
      .catch(error => Logger.error("啟動時載入警報映射失敗", error))
      .finally(() => AlarmManager.startPolling());
    
    Logger.info("伺服器初始化完成");
  } catch (error) {
    Logger.error("伺服器初始化失敗", error);
    process.exit(1);
  }
}

// 優雅關閉處理
const gracefulShutdown = (signal) => {
  if (isShuttingDown) {
    Logger.warn('已在關閉中，忽略重複信號');
    return;
  }
  
  isShuttingDown = true;
  Logger.info(`收到 ${signal} 信號，正在優雅關閉...`);
  
  // 設定強制退出超時（縮短為 5 秒）
  const forceExitTimer = setTimeout(() => {
    Logger.error('強制退出：關閉超時');
    process.exit(1);
  }, 5000);
  
  // 停止點位清單更新
  if (AppState.tagTimer) {
    clearTimeout(AppState.tagTimer);
    AppState.tagTimer = null;
  }

  // 停止輪詢
  if (AppState.pollingTimer) {
    clearTimeout(AppState.pollingTimer);
    AppState.pollingTimer = null;
    Logger.info('已停止輪詢');
  }
  
  // 先關閉 Socket.IO 伺服器（斷開所有客戶端）
  Logger.info('正在關閉 Socket.IO 連接...');
  io.close((err) => {
    if (err) {
      Logger.error('Socket.IO 關閉錯誤', err);
    } else {
      Logger.info('Socket.IO 伺服器已關閉');
    }
    
    // 再關閉 HTTP 伺服器
    Logger.info('正在關閉 HTTP 伺服器...');
    http.close((err) => {
      if (err) {
        Logger.error('HTTP 伺服器關閉錯誤', err);
      } else {
        Logger.info('HTTP 伺服器已關閉');
      }
      
      clearTimeout(forceExitTimer);
      Logger.info('伺服器已完全關閉');
      process.exit(0);
    });
  });
};

// 監聽關閉信號
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

process.on('unhandledRejection', (reason, promise) => {
  Logger.error('未處理的 Promise 拒絕', reason);
});

process.on('uncaughtException', (error) => {
  Logger.error('未捕獲的異常', error);
  process.exit(1);
});

// 啟動應用程式
initializeApp();