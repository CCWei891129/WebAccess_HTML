// 常數定義
const CONFIG = {
  POLL_INTERVAL: 2000,
  DEBOUNCE_DELAY: 300,
  NOTIFICATION_DURATION: 2000,
  SYNC_NOTIFICATION_DURATION: 3000,
  POPUP_CLEAR_DELAY: 3000,
  ALARM_ROTATE_INTERVAL: 5000
};

// Socket.IO 連接用於即時設定同步
// 舊版曾把存取金鑰存在瀏覽器裡，現已不需要，順便清掉
try { localStorage.removeItem("webaccessAccessToken"); } catch {}

const socket = io({
  autoConnect: false
});

// DOM 元素快取
const DOM = {
  container: document.getElementById("popupContainer"),
  settingBtn: document.getElementById("settingBtn"),
  settingModal: document.getElementById("settingModal"),
  closeSettingsBtn: document.getElementById("closeSettingsBtn"),
  saveSettingsBtn: document.getElementById("saveSettingsBtn"),
  alarmOptions: document.getElementById("alarmOptions"),
  connectionIndicator: document.getElementById("connectionIndicator"),
  statusDot: document.getElementById("statusDot"),
  statusText: document.getElementById("statusText"),
  monitorCount: document.getElementById("monitorCount"),
  connectionStatus: document.getElementById("connectionStatus"),
  mediaContainer: document.getElementById("mediaContainer"),
  mediaContent: document.getElementById("mediaContent")
};

class AlarmSoundManager {
  static enabled = true;
  static active = false;
  static audio = null;

  static setActive(active) {
    this.active = active;
    if (active) {
      this.start();
    } else {
      this.stop();
    }
  }

  static start() {
    if (!this.enabled || !this.active) return;
    if (!this.audio) {
      this.audio = new Audio(`/media/alarm_sound.mp3?v=${Date.now()}`);
      this.audio.loop = true;
      this.audio.preload = 'auto';
      this.audio.onerror = () => {
        console.error('警報音檔載入失敗，請確認 public/media/alarm_sound.mp3 存在且格式正確');
      };
    }

    if (this.audio.paused) {
      this.audio.play().catch(error => {
        console.warn('警報音播放失敗，請確認設備允許自動播放音訊:', error);
      });
    }
  }

  static stop() {
    if (!this.audio) return;
    this.audio.pause();
    this.audio.currentTime = 0;
  }
}

// 狀態管理
const AppState = {
  lastKey: null,
  alarmMap: new Map(), // 使用 Map 提升查找性能
  selectedAlarms: new Set(),
  csvLoaded: false,
  lastAlarmStatus: {},
  sortedAlarms: [],
  lastMarqueeHTML: '',
  pollingTimer: null,
  currentPollInterval: null,
  retryCount: 0,
  maxRetries: 3,
  // 為 BrightSign 優化：減少不必要的 DOM 更新
  lastStatusHash: '',
  lastActiveAlarmKey: '',
  lastConnectionStatus: null,
  lastDOMUpdate: 0,
  popupClearTimer: null,
  alarmRotateTimer: null,
  alarmRotateIndex: 0,
  activeAlarmEntries: [],
  webaccessConnected: null,
  webaccessDownSince: null,   // 伺服器回報的 WebAccess 斷線起始時間
  webaccessErrorType: null,   // 斷線原因：network / auth / response
  serverReady: null,          // false = 伺服器剛啟動、還沒有真實警報資料
  serverDownSince: null,      // 本頁偵測到與監控伺服器斷線的時間
  // PopupManager 狀態追蹤
  lastPopupContent: '',
  lastPopupResolved: null
};

// 防抖函數
function debounce(func, wait) {
  let timeout;
  return function executedFunction(...args) {
    const later = () => {
      clearTimeout(timeout);
      func(...args);
    };
    clearTimeout(timeout);
    timeout = setTimeout(later, wait);
  };
}

// 網路請求工具類
class NetworkUtils {
  static async fetchWithRetry(url, options = {}, maxRetries = 3) {
    let lastError;
    
    for (let i = 0; i < maxRetries; i++) {
      try {
        const response = await fetch(url, options);
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        return response;
      } catch (error) {
        lastError = error;
        if (i < maxRetries - 1) {
          // 指數退避：等待時間隨重試次數增加
          await new Promise(resolve => setTimeout(resolve, Math.pow(2, i) * 1000));
        }
      }
    }
    throw lastError;
  }

  static async loadSettings() {
    try {
      const response = await this.fetchWithRetry('/api/alarm-settings');
      const data = await response.json();
      
      if (Array.isArray(data.selectedAlarms)) {
        AppState.selectedAlarms = new Set(data.selectedAlarms);
        UI.updateMonitorCount();
        console.log('成功載入伺服器設定:', data.selectedAlarms.length, '項警報');
        AlarmManager.handleAlarmStatus(AppState.lastAlarmStatus, true);
      } else {
        console.warn('伺服器回應格式錯誤，清空警報選擇');
        AppState.selectedAlarms.clear();
        UI.updateMonitorCount();
        AlarmManager.handleAlarmStatus(AppState.lastAlarmStatus, true);
      }
    } catch (err) {
      console.error('無法載入伺服器設定:', err.message);
      console.log('清空警報選擇，請重新設定');
      AppState.selectedAlarms.clear();
      UI.updateMonitorCount();
      AlarmManager.handleAlarmStatus(AppState.lastAlarmStatus, true);
    }
  }
}

// 斷線橫幅：連線中斷時在畫面頂端明顯提示「目前顯示的不是即時狀態」
class ConnectionBanner {
  static element = null;
  static lastText = null;

  static formatTime(value) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    const now = new Date();
    const sameDay = date.toDateString() === now.toDateString();
    const day = sameDay ? '' : `${date.getMonth() + 1}/${date.getDate()} `;
    return `${day}${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  static update(connected, webaccessConnected) {
    let text = '';
    if (!connected) {
      if (!AppState.serverDownSince) AppState.serverDownSince = new Date().toISOString();
      text = `⚠ 與監控伺服器連線中斷（${this.formatTime(AppState.serverDownSince)} 起），畫面不是即時狀態`;
    } else {
      AppState.serverDownSince = null;
      if (webaccessConnected === false) {
        const since = this.formatTime(AppState.webaccessDownSince);
        const reason = {
          auth: 'WebAccess 帳號或密碼錯誤',
          response: 'WebAccess 回應錯誤（請檢查專案名稱設定）'
        }[AppState.webaccessErrorType] || 'WebAccess 連線中斷';
        text = `⚠ ${reason}${since ? `（${since} 起）` : ''}，畫面警報狀態可能不是最新`;
      } else if (AppState.serverReady === false) {
        text = '⏳ 監控伺服器剛啟動，正在取得最新警報狀態…';
      }
    }

    if (text === this.lastText) return;
    this.lastText = text;

    if (!this.element) {
      this.element = document.createElement('div');
      this.element.className = 'connection-banner';
      this.element.setAttribute('role', 'alert');
      document.body.appendChild(this.element);
    }
    this.element.textContent = text;
    this.element.hidden = !text;
  }
}

// UI 操作工具類
class UI {
  static updateMonitorCount() {
    DOM.monitorCount.textContent = `${AppState.selectedAlarms.size} 項`;
    const selectedCount = document.getElementById("selectedCount");
    if (selectedCount) {
      selectedCount.textContent = `已選擇 ${AppState.selectedAlarms.size} 項／總共 ${AppState.alarmMap.size} 個點位`;
    }
  }

  static updateConnectionStatus(connected, webaccessConnected = AppState.webaccessConnected) {
    // BrightSign 優化：避免重複的連接狀態更新
    ConnectionBanner.update(connected, webaccessConnected);

    const statusKey = `${connected}_${webaccessConnected}`;
    if (AppState.lastConnectionStatus === statusKey) {
      return; // 狀態未變化，跳過更新
    }
    
    AppState.lastConnectionStatus = statusKey;
    if (!connected) {
      DOM.connectionIndicator.className = "connection-icon disconnected";
      DOM.connectionIndicator.setAttribute("aria-label", "系統連線中斷");
      DOM.connectionIndicator.title = "系統連線中斷";
      DOM.connectionStatus.textContent = "連接中斷";
      DOM.connectionStatus.style.color = "var(--danger-color)";
      DOM.statusDot.className = "status-dot danger";
      DOM.statusText.textContent = "連接異常";
      return;
    }

    if (webaccessConnected === false) {
      DOM.connectionIndicator.className = "connection-icon pending";
      DOM.connectionIndicator.setAttribute("aria-label", "WebAccess 連線中斷");
      DOM.connectionIndicator.title = "WebAccess 連線中斷";
      DOM.connectionStatus.textContent = "WebAccess 中斷";
      DOM.connectionStatus.style.color = "var(--warning-color)";
      DOM.statusDot.className = "status-dot warning";
      DOM.statusText.textContent = "WebAccess 連線中斷";
      AppState.retryCount = 0;
      return;
    }

    DOM.connectionIndicator.className = "connection-icon connected";
    DOM.connectionIndicator.setAttribute("aria-label", "系統已連線");
    DOM.connectionIndicator.title = "系統已連線";
    DOM.connectionStatus.textContent = "已連接";
    DOM.connectionStatus.style.color = "var(--success-color)";
    DOM.statusDot.className = "status-dot";
    DOM.statusText.textContent = "系統正常運行中";
    AppState.retryCount = 0; // 重置重試計數
  }

  static showNotification(message, type = 'success', duration = CONFIG.NOTIFICATION_DURATION) {
    const notification = document.createElement("div");
    notification.className = `${type}-notification`;
    notification.innerHTML = `<span>${message}</span>`;
    document.body.appendChild(notification);
    
    setTimeout(() => {
      notification.remove();
    }, duration);
  }

  static clearSearchInput() {
    const searchInput = document.getElementById("searchAlarm");
    if (searchInput) {
      searchInput.value = "";
    }
  }

  static resetStatus() {
    DOM.container.innerHTML = "";
    AppState.lastKey = null;
    AppState.lastPopupContent = "";
    AppState.lastPopupResolved = null;
    DOM.statusDot.className = "status-dot";
    DOM.statusText.textContent = "系統正常運行中";
  }
}

// 初始化載入設定
NetworkUtils.loadSettings();

// Socket 事件處理
socket.on('settings-updated', (data) => {
  if (!Array.isArray(data.selectedAlarms)) return;
  if (SettingsModal.isOpen()) {
    // 設定視窗開著：不覆蓋使用者正在勾選的內容，只更新「放棄時要還原成」的版本
    SettingsModal.snapshot = new Set(data.selectedAlarms);
    return;
  }
  AppState.selectedAlarms = new Set(data.selectedAlarms);
  console.log('收到設定更新廣播:', data.selectedAlarms.length, '項警報');
  console.log('廣播的資料:', data.selectedAlarms);
  console.log('當前客戶端狀態:', [...AppState.selectedAlarms]);
  
  // 完全停用 Socket.IO 廣播對客戶端狀態的更新
  // 每個客戶端維護自己的狀態，只通過自己的操作來更新
  console.log('收到廣播但不更新客戶端狀態，每個客戶端維護自己的狀態');
  console.log('廣播資料:', data.selectedAlarms, '客戶端狀態:', [...AppState.selectedAlarms]);
  
  UI.updateMonitorCount();
  
  // 不在模態框開啟時更新 checkbox 狀態，避免干擾用戶操作
  // 如果需要同步其他客戶端，可以在模態框關閉時處理
  if (!DOM.settingModal.classList.contains('hidden')) {
    console.log('模態框開啟中，跳過 checkbox 狀態更新以避免干擾用戶操作');
  }
  
  // 立即應用新設定到警報監控
  AlarmManager.handleAlarmStatus(AppState.lastAlarmStatus, true);
  
  // 更新跑馬燈
  if (AppState.lastAlarmStatus && typeof MarqueeManager.update === 'function') {
    const activeEntries = AlarmManager.getActiveEntries(AppState.lastAlarmStatus);
    MarqueeManager.update(activeEntries);
  }
  
  // 顯示設定同步提示
  UI.showNotification('設定已從其他設備同步', 'sync', CONFIG.SYNC_NOTIFICATION_DURATION);
});

// 即時警報狀態更新 - 這是關鍵的即時更新功能！
// 套用伺服器送來的警報狀態（Socket 推播與輪詢共用）
function applyServerStatus(data, source = 'socket') {
  ReactionTimer.ack(data);
  if (typeof data.webaccessConnected !== 'undefined') {
    AppState.webaccessConnected = data.webaccessConnected;
  }
  if (typeof data.webaccessDownSince !== 'undefined') {
    AppState.webaccessDownSince = data.webaccessDownSince;
  }
  if (typeof data.webaccessErrorType !== 'undefined') {
    AppState.webaccessErrorType = data.webaccessErrorType;
  }

  // ready=false：伺服器剛重啟、還沒從 WebAccess 拿到真實資料。
  // 這時送來的空狀態不可信，維持目前畫面（不顯示「已解除」、不停警報音）
  AppState.serverReady = data.ready !== false;
  UI.updateConnectionStatus(true, AppState.webaccessConnected);
  if (!AppState.serverReady) return;

  AppState.lastAlarmStatus = data.status || {};
  const before = ReactionTimer.before();
  AlarmManager.handleAlarmStatus(AppState.lastAlarmStatus);
  ReactionTimer.after(before, data, source);
}

// 看板反應時間診斷：新警報出現時，記錄「開始處理 → 畫面顯示 → 樓層圖完成」各花多久，
// 以及這段時間前後頁面有沒有被其他工作（例如繪製 PDF）卡住，回報給伺服器（/diagnostics 查看）。
// 只做記錄，不影響任何顯示。
const ReactionTimer = {
  LAG_TICK: 250,
  lagSamples: [],   // [時間, 卡住毫秒]

  startLagMonitor() {
    let last = performance.now();
    setInterval(() => {
      const now = performance.now();
      const lag = now - last - this.LAG_TICK;
      last = now;
      if (lag > 100) this.lagSamples.push([now, Math.round(lag)]);
      while (this.lagSamples.length && now - this.lagSamples[0][0] > 60000) this.lagSamples.shift();
    }, this.LAG_TICK);
  },

  maxLag(from, to) {
    return this.lagSamples
      .filter(([time, lag]) => time >= from && time - lag <= to)
      .reduce((max, [, lag]) => Math.max(max, lag), 0);
  },

  ack(data) {
    try {
      if (data && data.seq && socket.connected) socket.emit('alarm-ack', { seq: data.seq });
    } catch {}
  },

  before() {
    return {
      at: performance.now(),
      names: new Set(AppState.activeAlarmEntries.map(([name]) => name)),
      carousel: MediaCarousel.running ? (MediaCarousel.currentType || '輪播') : '警報畫面'
    };
  },

  after(before, data, source) {
    try {
      const newNames = AppState.activeAlarmEntries.map(([name]) => name).filter(name => !before.names.has(name));
      if (newNames.length === 0) return;
      this.measure(before, data, source, newNames[newNames.length - 1]);
    } catch (error) {
      console.warn('反應時間診斷失敗:', error.message);
    }
  },

  measure(before, data, source, alarm) {
    const report = {
      seq: data.seq,
      source,
      alarm,
      carousel: before.carousel,
      screen: `${window.innerWidth}x${window.innerHeight}`,
      maxLagBeforeMs: this.maxLag(before.at - 15000, before.at)
    };

    // 畫面實際畫出來的時間：等兩個畫面更新週期
    requestAnimationFrame(() => requestAnimationFrame(() => {
      report.handleToPaintMs = performance.now() - before.at;
      const img = DOM.container.querySelector('.alarm-popup .floor-plan-img');
      if (!img) return this.send(report, before);

      const finish = async () => {
        report.imageMs = performance.now() - before.at;
        const floorPath = (img.getAttribute('src') || '').split('?')[0].replace(/\.[^.]+$/, '');
        const entries = performance.getEntriesByType('resource').filter(entry => floorPath && entry.name.includes(floorPath) && entry.startTime >= before.at - 50);
        report.imageAttempts = entries.length;
        const hit = entries[entries.length - 1];
        if (hit) {
          report.imageDownloadMs = hit.duration;
          report.imageKB = (hit.encodedBodySize || hit.transferSize || 0) / 1024;
        }
        if (img.naturalWidth) {
          report.imageSize = `${img.naturalWidth}x${img.naturalHeight}`;
          const decodeStart = performance.now();
          try { await img.decode(); } catch {}
          report.imageDecodeMs = performance.now() - decodeStart;
        } else {
          report.imageSize = '找不到圖';
        }
        this.send(report, before);
      };

      if (img.complete && (img.naturalWidth || img.style.display === 'none')) return finish();
      let done = false;
      const once = () => { if (!done) { done = true; finish(); } };
      img.addEventListener('load', once);
      // 找不到圖時會依序嘗試多種副檔名，等最後結果
      const watcher = setInterval(() => { if (img.style.display === 'none') { clearInterval(watcher); once(); } }, 200);
      setTimeout(() => { clearInterval(watcher); once(); }, 60000);
    }));
  },

  send(report, before) {
    report.maxLagAfterMs = this.maxLag(before.at, performance.now());
    try { socket.emit('client-timing', report); } catch {}
  }
};

socket.on('alarm-status-update', (data) => {
  console.log('收到警報狀態即時更新');
  // 重置重試計數，因為 Socket.IO 連接正常
  AppState.retryCount = 0;
  applyServerStatus(data);
});

// 輪播媒體在管理頁被更新了 → 正在輪播就從第一個重新開始；警報顯示中不打斷，等回到輪播時自然會讀到新清單
socket.on('media-updated', () => {
  console.log('輪播媒體已更新');
  if (MediaCarousel.running) {
    MediaCarousel.stop();
    MediaCarousel.start();
  }
});

// 播放速度在管理頁被調整了 → 從下一個畫面開始套用
socket.on('carousel-settings-updated', (settings) => {
  console.log('播放速度已更新', settings);
  MediaCarousel.applySettings(settings);
  MediaCarousel.rescheduleCurrentWait();
});

// 伺服器的點位清單更新了（新增／改名點位）→ 重新載入
socket.on('alarm-map-updated', () => {
  console.log('點位清單已更新，重新載入');
  CSVLoader.loadAlarmMap();
});

socket.on('webaccess-status', (data) => {
  AppState.webaccessConnected = Boolean(data?.connected);
  AppState.webaccessDownSince = data?.downSince || null;
  AppState.webaccessErrorType = data?.errorType || null;
  // 收到 Socket 事件代表與本機伺服器的連線正常
  UI.updateConnectionStatus(true, AppState.webaccessConnected);
});

// Socket.IO 連接狀態處理
socket.on('connect', () => {
  console.log('Socket.IO 已連接');
  UI.updateConnectionStatus(true);
  AppState.retryCount = 0;
  
  // Socket 恢復後，輪詢改回正常頻率
  if (AppState.pollingTimer) AlarmManager.setPollInterval(CONFIG.POLL_INTERVAL);

  // 連接後立即請求最新狀態
  AlarmManager.pollStatus();
});

socket.on('disconnect', () => {
  console.log('Socket.IO 已斷線，將使用輪詢備援');
  UI.updateConnectionStatus(false);
  
  // 增加輪詢頻率作為備援
  if (AppState.pollingTimer) {
    AlarmManager.setPollInterval(CONFIG.POLL_INTERVAL / 2);
  }
});

socket.on('connect_error', (error) => {
  console.warn('Socket.IO 連接錯誤:', error.message);
  UI.updateConnectionStatus(false);
});

// 警報管理類
class AlarmManager {
  static getAlarmCodeByName(name) {
    for (const [code, alarmName] of AppState.alarmMap) {
      if (alarmName === name) return code;
    }
    return null;
  }

  static getFloorFromName(name) {
    // 簡單邏輯：有 "_" 就取第一個 "_" 之前的部分，沒有就取整個名稱
    if (!name || typeof name !== 'string') {
      return null; // 無效名稱
    }
    
    if (name.includes('_')) {
      // 有 "_"，取第一個 "_" 之前的部分
      const floor = name.split('_')[0].trim();
      return floor || null; // 如果是空字串則回傳 null
    } else {
      // 沒有 "_"，取整個名稱
      return name.trim();
    }
  }

  static getActiveEntries(alarmStatus) {
    return Object.entries(alarmStatus).filter(([name, isCleared]) => {
      const code = this.getAlarmCodeByName(name);
      // 修改：只要是被選中監控的警報就顯示，不管isCleared狀態
      return AppState.selectedAlarms.has(code);
    });
  }

  static checkCurrentAlarms() {
    this.handleAlarmStatus(AppState.lastAlarmStatus, true);
  }

  static async pollStatus() {
    try {
      const response = await NetworkUtils.fetchWithRetry('/api/alarm-status');
      const data = await response.json();
      applyServerStatus(data, 'poll');

      // 請求成功：重置失敗計數，並把先前因失敗而放慢的輪詢改回來
      AppState.retryCount = 0;
      if (AppState.pollingTimer) {
        this.setPollInterval(socket.connected ? CONFIG.POLL_INTERVAL : CONFIG.POLL_INTERVAL / 2);
      }
    } catch (err) {
      console.error('取得警報狀態失敗:', err.message);
      UI.updateConnectionStatus(false);
      AppState.retryCount++;
      
      // 如果連續失敗，增加輪詢間隔
      if (AppState.retryCount > AppState.maxRetries) {
        console.warn('連續失敗次數過多，將降低輪詢頻率');
        this.setPollInterval(CONFIG.POLL_INTERVAL * 2);
      }
    }
  }

  // 設定輪詢間隔；間隔沒變就不重建計時器
  static setPollInterval(ms) {
    if (AppState.pollingTimer && AppState.currentPollInterval === ms) return;
    if (AppState.pollingTimer) clearInterval(AppState.pollingTimer);
    AppState.currentPollInterval = ms;
    AppState.pollingTimer = setInterval(() => this.pollStatus(), ms);
  }

  static stopAlarmRotation() {
    if (AppState.alarmRotateTimer !== null) {
      clearInterval(AppState.alarmRotateTimer);
      AppState.alarmRotateTimer = null;
    }
    AppState.alarmRotateIndex = 0;
    AppState.activeAlarmEntries = [];
  }

  static showActiveAlarmAt(index) {
    const entry = AppState.activeAlarmEntries[index];
    if (!entry) return;

    const [name] = entry;
    const floor = this.getFloorFromName(name);

    if (AppState.lastActiveAlarmKey !== name || !DOM.container.querySelector('.active-alert')) {
      AppState.lastKey = name;
      AppState.lastActiveAlarmKey = name;
      PopupManager.show(`${name}`, false, floor);
    }
  }

  static handleAlarmStatus(alarmStatus, force = false) {
    const activeEntries = this.getActiveEntries(alarmStatus);
    AlarmSoundManager.setActive(activeEntries.length > 0);

    // BrightSign 優化：生成狀態雜湊值，避免相同狀態的重複處理
    const statusStr = JSON.stringify(alarmStatus);
    const statusHash = this.simpleHash(statusStr);
    
    if (!force && AppState.lastStatusHash === statusHash) {
      return; // 狀態未變化，完全跳過 DOM 更新
    }
    
    AppState.lastStatusHash = statusHash;
    // 限制 DOM 更新頻率（BrightSign 優化）
    // 只在跑馬燈內容真的改變時才更新
    MarqueeManager.update(activeEntries);
    
    if (activeEntries.length > 0) {
      if (AppState.popupClearTimer !== null) {
        clearTimeout(AppState.popupClearTimer);
        AppState.popupClearTimer = null;
      }
      MediaCarousel.stop();

      // 跳圖規則：
      // 1. 有新出現的警報（上一次沒有的）→ 立刻跳到最新那一筆，並重新計時讓它完整顯示
      // 2. 沒有新警報 → 繼續顯示目前這一筆（若它已解除，就顯示同位置的下一筆）
      const previousNames = new Set(AppState.activeAlarmEntries.map(([name]) => name));
      const names = activeEntries.map(([name]) => name);
      const newNames = names.filter(name => !previousNames.has(name));
      AppState.activeAlarmEntries = activeEntries;

      let index;
      if (newNames.length > 0) {
        index = names.indexOf(newNames[newNames.length - 1]);
      } else {
        const currentIndex = names.indexOf(AppState.lastActiveAlarmKey);
        index = currentIndex >= 0 ? currentIndex : Math.min(AppState.alarmRotateIndex, names.length - 1);
      }
      AppState.alarmRotateIndex = index;
      this.showActiveAlarmAt(index);

      if (activeEntries.length === 1) {
        if (AppState.alarmRotateTimer !== null) {
          clearInterval(AppState.alarmRotateTimer);
          AppState.alarmRotateTimer = null;
        }
      } else if (newNames.length > 0 || AppState.alarmRotateTimer === null) {
        // 重新計時：剛跳過去的警報會完整顯示一個輪流間隔
        if (AppState.alarmRotateTimer !== null) clearInterval(AppState.alarmRotateTimer);
        AppState.alarmRotateTimer = setInterval(() => {
          if (AppState.activeAlarmEntries.length <= 1) {
            this.stopAlarmRotation();
            return;
          }
          AppState.alarmRotateIndex = (AppState.alarmRotateIndex + 1) % AppState.activeAlarmEntries.length;
          this.showActiveAlarmAt(AppState.alarmRotateIndex);
        }, CONFIG.ALARM_ROTATE_INTERVAL);
      }

      // 只在狀態真的改變時才更新狀態指示器
      if (DOM.statusDot.className !== "status-dot danger") {
        DOM.statusDot.className = "status-dot danger";
      }
      if (DOM.statusText.textContent !== "檢測到警報") {
        DOM.statusText.textContent = "檢測到警報";
      }
    } else {
      this.stopAlarmRotation();
      MediaCarousel.start();
      // 修復：只有在之前確實有警報的情況下才顯示「已解除」訊息
      if (AppState.lastActiveAlarmKey && AppState.lastKey) {
        PopupManager.show(`已解除：${AppState.lastKey}`, true);
        AppState.lastKey = null;
        AppState.lastActiveAlarmKey = '';
        
        // 只在狀態真的需要改變時才更新
        if (DOM.statusDot.className !== "status-dot") {
          DOM.statusDot.className = "status-dot";
        }
        if (DOM.statusText.textContent !== "系統正常運行中") {
          DOM.statusText.textContent = "系統正常運行中";
        }
        
        AppState.popupClearTimer = setTimeout(() => {
          AppState.popupClearTimer = null;
          if (!AppState.lastActiveAlarmKey && DOM.container.innerHTML !== "") {
            DOM.container.innerHTML = ""; 
          }
        }, CONFIG.POPUP_CLEAR_DELAY);
      } else if (!AppState.lastActiveAlarmKey) {
        // 修復：頁面初始載入時如果沒有警報，確保顯示正常狀態
        if (DOM.statusDot.className !== "status-dot") {
          DOM.statusDot.className = "status-dot";
        }
        if (DOM.statusText.textContent !== "系統正常運行中") {
          DOM.statusText.textContent = "系統正常運行中";
        }
        // 確保容器清空，但避免重複清空
        if (DOM.container.innerHTML !== "") {
          DOM.container.innerHTML = "";
        }
      }
    }
  }

  // 簡單雜湊函數（BrightSign 優化）
  static simpleHash(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // 轉換為 32 位整數
    }
    return hash;
  }

  static async startPolling() {
    // 立即執行一次，並確保初始狀態正確顯示
    await this.pollStatus();
    
    // 頁面載入後立即處理當前警報狀態（即使沒有變化也要顯示）
    if (AppState.lastAlarmStatus && Object.keys(AppState.lastAlarmStatus).length > 0) {
      // 強制重新處理一次，確保頁面刷新後能立即顯示警報
      const previousHash = AppState.lastStatusHash;
      AppState.lastStatusHash = null; // 暫時清空hash，強制更新
      this.handleAlarmStatus(AppState.lastAlarmStatus);
      AppState.lastStatusHash = previousHash; // 恢復hash
    }
    
    // 設定定期輪詢（pollStatus 失敗時可能已建立較慢的計時器，統一交給 setPollInterval）
    if (!AppState.pollingTimer) this.setPollInterval(CONFIG.POLL_INTERVAL);
  }
}

class MediaCarousel {
  // 預設停留時間，實際值由伺服器的播放速度設定決定（管理頁 /manage 可調整）
  static IMAGE_DURATION = 5000;
  static PDF_PAGE_DURATION = 5000;

  static applySettings(settings) {
    const seconds = value => (Number.isFinite(value) && value > 0 ? value * 1000 : null);
    this.IMAGE_DURATION = seconds(settings?.imageSeconds) ?? this.IMAGE_DURATION;
    this.PDF_PAGE_DURATION = seconds(settings?.pdfPageSeconds) ?? this.PDF_PAGE_DURATION;
  }

  static items = [];
  static index = 0;
  static generation = 0;
  static itemToken = 0;
  static running = false;
  static timer = null;
  static resolveWait = null;
  static waitInfo = null;
  static currentType = null;
  static video = null;
  static pdfDocument = null;

  static async start() {
    if (this.running) return;

    this.running = true;
    const generation = ++this.generation;
    DOM.mediaContainer.hidden = false;

    try {
      const response = await NetworkUtils.fetchWithRetry('/api/media');
      const data = await response.json();
      if (generation !== this.generation) return;
      if (!Array.isArray(data.media)) {
        throw new Error('伺服器回應的媒體清單格式錯誤');
      }

      this.items = data.media;
      this.applySettings(data.settings);
      this.index = 0;
      if (this.items.length === 0) {
        DOM.mediaContent.textContent = '尚無輪播媒體';
        return;
      }
      this.showNext(generation);
    } catch (error) {
      if (generation !== this.generation) return;
      console.error('載入輪播媒體清單失敗:', error.message);
      DOM.mediaContent.textContent = '無法載入輪播媒體清單';
    }
  }

  static stop() {
    this.running = false;
    this.generation++;
    this.itemToken++;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.waitInfo = null;
    if (this.resolveWait) {
      this.resolveWait();
      this.resolveWait = null;
    }
    if (this.video) {
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
      this.video = null;
    }
    if (this.pdfDocument) {
      this.pdfDocument.destroy();
      this.pdfDocument = null;
    }
    DOM.mediaContainer.hidden = true;
    DOM.mediaContent.replaceChildren();
  }

  static showNext(generation) {
    if (!this.running || generation !== this.generation || this.items.length === 0) return;

    const item = this.items[this.index];
    this.currentType = { image: '圖片', video: '影片', pdf: 'PDF' }[item?.type] || null;
    const itemToken = ++this.itemToken;
    this.index = (this.index + 1) % this.items.length;

    if (item.type === 'image') {
      const image = document.createElement('img');
      image.alt = item.name;
      image.src = item.url;
      image.decode().then(() => {
        if (generation === this.generation && itemToken === this.itemToken) {
          DOM.mediaContent.replaceChildren(image);
          this.wait(this.IMAGE_DURATION, generation, true, 'image');
        }
      }).catch(() => {
        if (generation === this.generation && itemToken === this.itemToken) {
          console.error(`無法載入輪播圖片：${item.name}`);
          this.showNext(generation);
        }
      });
      return;
    }

    if (item.type === 'video') {
      DOM.mediaContent.replaceChildren();
      const video = document.createElement('video');
      let advanced = false;
      const advance = () => {
        if (advanced || generation !== this.generation || itemToken !== this.itemToken) return;
        advanced = true;
        this.showNext(generation);
      };
      this.video = video;
      video.autoplay = true;
      video.muted = true;
      video.playsInline = true;
      video.onended = advance;
      video.onerror = () => {
        console.error(`無法播放輪播影片：${item.name}`);
        advance();
      };
      video.src = item.url;
      DOM.mediaContent.appendChild(video);
      video.play().catch(error => {
        if (generation === this.generation && itemToken === this.itemToken) {
          console.error(`影片自動播放失敗：${item.name}`, error);
          advance();
        }
      });
      return;
    }

    this.showPdf(item, generation, itemToken);
  }

  static async showPdf(item, generation, itemToken) {
    try {
      const pdfjs = await import('/vendor/pdfjs/pdf.mjs');
      if (generation !== this.generation || itemToken !== this.itemToken) return;
      pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.mjs';
      const documentTask = pdfjs.getDocument(item.url);
      const pdf = await documentTask.promise;
      this.pdfDocument = pdf;

      let pageNumber = 1;
      while (pageNumber <= pdf.numPages) {
        if (generation !== this.generation || itemToken !== this.itemToken) {
          await pdf.destroy();
          return;
        }

        const page = await pdf.getPage(pageNumber);
        const baseViewport = page.getViewport({ scale: 1 });
        const containerWidth = DOM.mediaContent.clientWidth || window.innerWidth;
        const containerHeight = DOM.mediaContent.clientHeight || window.innerHeight;
        const rawScale = Math.min(
          containerWidth / baseViewport.width,
          containerHeight / baseViewport.height
        );
        const scale = rawScale > 0 && Number.isFinite(rawScale) ? rawScale : 1;
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        if (!context) throw new Error('無法建立 PDF 畫布');

        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        await page.render({ canvasContext: context, viewport }).promise;
        if (generation !== this.generation || itemToken !== this.itemToken) {
          await pdf.destroy();
          if (this.pdfDocument === pdf) this.pdfDocument = null;
          return;
        }
        DOM.mediaContent.replaceChildren(canvas);
        if (generation !== this.generation || itemToken !== this.itemToken) {
          await pdf.destroy();
          if (this.pdfDocument === pdf) this.pdfDocument = null;
          return;
        }
        await this.wait(this.PDF_PAGE_DURATION, generation, false, 'pdf');
        if (generation !== this.generation || itemToken !== this.itemToken) {
          await pdf.destroy();
          if (this.pdfDocument === pdf) this.pdfDocument = null;
          return;
        }
        pageNumber++;
      }

      await pdf.destroy();
      if (this.pdfDocument === pdf) this.pdfDocument = null;
      if (generation === this.generation && itemToken === this.itemToken && this.running) {
        this.showNext(generation);
      }
    } catch (error) {
      if (this.pdfDocument) {
        await this.pdfDocument.destroy().catch(() => {});
        this.pdfDocument = null;
      }
      if (generation === this.generation && itemToken === this.itemToken) {
        console.error(`無法顯示輪播 PDF：${item.name}`, error);
        this.showNext(generation);
      }
    }
  }

  // kind：'image' 或 'pdf'，播放速度改變時用來重新計算目前這一張還要停多久
  static wait(duration, generation, advance = true, kind = null) {
    return new Promise(resolve => {
      this.resolveWait = resolve;
      const done = () => {
        this.timer = null;
        this.resolveWait = null;
        this.waitInfo = null;
        if (advance && generation === this.generation) this.showNext(generation);
        resolve();
      };
      this.waitInfo = { kind, startedAt: Date.now(), done };
      this.timer = setTimeout(done, duration);
    });
  }

  // 播放速度改變時，正在顯示的圖片／PDF 頁改用新秒數（扣掉已經停留的時間）
  static rescheduleCurrentWait() {
    const info = this.waitInfo;
    if (!this.timer || !info?.kind) return;
    const duration = info.kind === 'image' ? this.IMAGE_DURATION : this.PDF_PAGE_DURATION;
    const remaining = Math.max(0, duration - (Date.now() - info.startedAt));
    clearTimeout(this.timer);
    this.timer = setTimeout(info.done, remaining);
  }
}

// CSV 載入管理類
class CSVLoader {
  static async loadAlarmMap() {
    // 移除 csvLoaded 檢查，每次都重新載入以確保獲取最新資料
    
    try {
      // 加上時間戳避免瀏覽器快取
      const timestamp = new Date().getTime();
      const response = await NetworkUtils.fetchWithRetry(`/alarm_map.csv?t=${timestamp}`);
      const csv = await response.text();
      
      // 清空舊的映射
      AppState.alarmMap.clear();
      
      console.log("收到的 CSV 內容：", csv.substring(0, 200) + "...");
      
      csv.split(/\r?\n/).forEach(line => {
        if (!line.trim()) return;
        const [code, name] = line.split(",");
        if (code && name) {
          AppState.alarmMap.set(code.trim(), name.trim());
        }
      });
      
      console.log(`重新載入警報映射，共 ${AppState.alarmMap.size} 項`);
      
      // 初始化排序後的警報列表並快取
      this.updateSortedAlarms();
      
      SettingsModal.renderAlarmOptions();
      UI.updateMonitorCount();
      AppState.csvLoaded = true;
      
      this.initializeEventListeners();
      AlarmManager.handleAlarmStatus(AppState.lastAlarmStatus, true);
      
    } catch (err) {
      console.error("載入警報映射失敗：", err);
      DOM.statusText.textContent = "載入配置失敗";
      DOM.statusDot.className = "status-dot warning";
    }
  }

  static updateSortedAlarms() {
    AppState.sortedAlarms = Array.from(AppState.alarmMap.entries())
      .sort(([codeA], [codeB]) => {
        const numA = parseInt(codeA) || 0;
        const numB = parseInt(codeB) || 0;
        return numA - numB;
      });
    
    console.log("排序後的警報列表：", AppState.sortedAlarms.map(([code, name]) => `${code}:${name}`).join(', '));
  }

  static listenersInitialized = false;

  static initializeEventListeners() {
    if (this.listenersInitialized) return;
    this.listenersInitialized = true;
    const searchInput = document.getElementById("searchAlarm");
    const selectAll = document.getElementById("selectAll");
    
    if (searchInput) {
      // 使用防抖搜尋
      const debouncedFilter = debounce((value) => {
        SettingsModal.filterAlarms(value);
      }, CONFIG.DEBOUNCE_DELAY);
      
      searchInput.addEventListener("input", (e) => {
        debouncedFilter(e.target.value);
      });
    }
    
    if (selectAll) {
      selectAll.addEventListener("change", (e) => {
        SettingsModal.handleSelectAll(e.target.checked);
      });
    }
  }
}

// 設定模態框管理類
class SettingsModal {
  static renderAlarmOptions() {
    this.filterAlarms("");
    this.updateSelectAllState();
  }

  static filterAlarms(searchText) {
    const filtered = AppState.sortedAlarms.filter(([code, name]) => {
      const searchLower = searchText.toLowerCase();
      return (
        code.toLowerCase().includes(searchLower) ||
        name.toLowerCase().includes(searchLower)
      );
    });
    this.renderFilteredAlarms(filtered);
    
    UI.updateMonitorCount();
  }

  static renderFilteredAlarms(alarms) {
    const fragment = document.createDocumentFragment();
    
    alarms.forEach(([code, name]) => {
      const label = document.createElement("label");
      label.className = "alarm-option";

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.id = code;
      checkbox.value = code;
      checkbox.checked = AppState.selectedAlarms.has(code);

      // 使用事件委託優化性能
      checkbox.addEventListener("change", (e) => {
        console.log(`Checkbox 變化: ${code}, 勾選: ${e.target.checked}`);
        if (e.target.checked) {
          AppState.selectedAlarms.add(code);
          console.log(`已添加 ${code}, 總計: ${AppState.selectedAlarms.size}`, [...AppState.selectedAlarms]);
        } else {
          AppState.selectedAlarms.delete(code);
          console.log(`已移除 ${code}, 總計: ${AppState.selectedAlarms.size}`, [...AppState.selectedAlarms]);
        }
        this.updateSelectAllState();
        UI.updateMonitorCount();
      });

      const text = document.createElement("span");
      text.textContent = `${code} - ${name}`;

      label.appendChild(checkbox);
      label.appendChild(text);
      fragment.appendChild(label);
    });
    
    DOM.alarmOptions.innerHTML = "";
    DOM.alarmOptions.appendChild(fragment);
  }

  static updateSelectAllState() {
    const selectAll = document.getElementById("selectAll");
    if (!selectAll) return;

    const checkboxes = document.querySelectorAll("#alarmOptions input[type='checkbox']");
    if (checkboxes.length === 0) {
      selectAll.checked = false;
      selectAll.indeterminate = false;
      return;
    }

    const allVisibleChecked = Array.from(checkboxes).every(cb => cb.checked);
    const someVisibleChecked = Array.from(checkboxes).some(cb => cb.checked);
    
    // 修正：基於當前可見項目的狀態來設定全選框
    selectAll.checked = allVisibleChecked;
    selectAll.indeterminate = someVisibleChecked && !allVisibleChecked;
  }

  static handleSelectAll(checked) {
    // 修正：處理所有警報項目，不只是當前可見的
    if (checked) {
      // 全選：將當前過濾結果中的所有項目添加到選取狀態
      const checkboxes = document.querySelectorAll("#alarmOptions input[type='checkbox']");
      checkboxes.forEach(cb => {
        cb.checked = true;
        AppState.selectedAlarms.add(cb.value);
      });
    } else {
      // 全不選：只取消當前可見項目的選取，保留被過濾掉的項目
      const checkboxes = document.querySelectorAll("#alarmOptions input[type='checkbox']");
      checkboxes.forEach(cb => {
        cb.checked = false;
        AppState.selectedAlarms.delete(cb.value);
      });
    }
    UI.updateMonitorCount();
  }

  static updateCheckboxStates(selectedAlarms) {
    // 修正：使用 AppState.selectedAlarms 而不是廣播的資料
    // 這樣可以確保客戶端狀態是正確的，包括被搜尋過濾掉的項目
    console.log('updateCheckboxStates 被調用，廣播資料:', selectedAlarms);
    console.log('當前客戶端狀態:', [...AppState.selectedAlarms]);
    
    // 只更新當前可見的 checkbox 狀態，基於客戶端的 AppState.selectedAlarms
    document.querySelectorAll("#alarmOptions input[type='checkbox']").forEach(cb => {
      cb.checked = AppState.selectedAlarms.has(cb.value);
    });
    
    this.updateSelectAllState();
  }

  // 開啟設定視窗時的已選清單；沒保存就關閉時用來還原
  static snapshot = null;

  static open() {
    this.snapshot = new Set(AppState.selectedAlarms);
    DOM.settingModal.classList.remove("hidden");
    UI.clearSearchInput();
    this.renderAlarmOptions();
  }

  static isOpen() {
    return !DOM.settingModal.classList.contains('hidden');
  }

  // saved = true 表示已成功保存；否則（按 X、Esc、點背景）放棄這次的勾選變更
  static close(saved = false) {
    UI.clearSearchInput();
    DOM.settingModal.classList.add("hidden");

    const snapshot = this.snapshot;
    this.snapshot = null;
    if (saved || !snapshot) return;

    const changed = snapshot.size !== AppState.selectedAlarms.size ||
      [...snapshot].some(code => !AppState.selectedAlarms.has(code));
    AppState.selectedAlarms = snapshot;
    UI.updateMonitorCount();
    if (changed) {
      AlarmManager.handleAlarmStatus(AppState.lastAlarmStatus, true);
      UI.showNotification('未保存，已還原為原本的監控設定', 'warning');
    }
  }

  static async saveSettings() {
    // 修正：不要重新設定 selectedAlarms，而是保持現有狀態
    // 因為 AppState.selectedAlarms 已經通過 checkbox change 事件即時更新了
    // 這樣可以確保被搜尋過濾掉的項目不會丟失其選取狀態
    
    console.log('保存前的所有選取項目:', [...AppState.selectedAlarms]);
    
    let loadingIndicator = null;
    
    try {
      loadingIndicator = this.showLoadingIndicator();
      const selectedAlarmsArray = [...AppState.selectedAlarms];
      
      const response = await NetworkUtils.fetchWithRetry('/api/alarm-settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ selectedAlarms: selectedAlarmsArray })
      });

      const result = await response.json();
      if (result.success) {
        console.log('設定已成功保存到伺服器');
        UI.showNotification('設定已儲存');
      } else {
        throw new Error('伺服器回應異常');
      }
    } catch (error) {
      console.error('保存設定失敗:', error.message);
      UI.showNotification('錯誤：無法保存設定到伺服器', 'error');
      return;
    } finally {
      if (loadingIndicator) loadingIndicator.remove();
    }

    UI.updateMonitorCount();
    this.close(true);
    
    // 立即清除當前警報顯示，讓新設定生效
    DOM.container.innerHTML = "";
    AppState.lastKey = null;
    UI.resetStatus();
    
    // 觸發一次警報檢查，立即應用新設定
    AlarmManager.checkCurrentAlarms();

    // 立即更新跑馬燈內容
    if (AppState.lastAlarmStatus && typeof MarqueeManager.update === 'function') {
      const activeEntries = AlarmManager.getActiveEntries(AppState.lastAlarmStatus);
      MarqueeManager.update(activeEntries);
    }
  }

  static showLoadingIndicator() {
    const indicator = document.createElement("div");
    indicator.className = "loading-indicator";
    indicator.innerHTML = `
      <div class="spinner"></div>
      <span>保存中...</span>
    `;
    document.body.appendChild(indicator);
    return indicator;
  }
}

// 初始化 CSV 載入
CSVLoader.loadAlarmMap();

// 彈出視窗管理類
class PopupManager {
  static show(text, isResolved = false, floor = null) {
    // BrightSign 防閃爍優化：只在內容真的改變時才更新 DOM
    const contentKey = `${text}_${isResolved}_${floor || ''}`;
    
    if (AppState.lastPopupContent === contentKey && 
        AppState.lastPopupResolved === isResolved) {
      return; // 內容未變化，跳過 DOM 操作
    }
    
    AppState.lastPopupContent = contentKey;
    AppState.lastPopupResolved = isResolved;
    const imageOnly = !isResolved && Boolean(floor);

    // 檢查是否已有相同類型的彈出視窗
    const existingPopup = DOM.container.querySelector('.alarm-popup');
    
    if (existingPopup &&
      existingPopup.classList.contains('resolved') === isResolved &&
      existingPopup.classList.contains('image-only') === imageOnly) {
      // 更新現有彈出視窗的文本，而不是重建整個 DOM
      const textElement = existingPopup.querySelector('.alarm-name, span');
      if (textElement && textElement.textContent !== text) {
        textElement.textContent = text;
      }
      
      // 處理樓層圖片更新
      if (!isResolved && floor) {
        const existingImg = existingPopup.querySelector('.floor-plan-img');
        
        if (!existingImg) {
          // 沒有圖片，新增一個
          const img = document.createElement("img");
          img.alt = `${floor} 樓層圖`;
          img.className = 'floor-plan-img';
          this.tryLoadImage(img, floor);
          existingPopup.appendChild(img);
        } else {
          // 有圖片，但檢查是否需要更換
          const currentAlt = existingImg.alt;
          const newAlt = `${floor} 樓層圖`;
          
          if (currentAlt !== newAlt) {
            // 樓層不同，需要更換圖片
            existingImg.alt = newAlt;
            this.tryLoadImage(existingImg, floor);
          }
        }
      } else if (isResolved || !floor) {
        // 解除警報或無樓層時，移除圖片
        const existingImg = existingPopup.querySelector('.floor-plan-img');
        if (existingImg) {
          existingImg.remove();
        }
      }
      return;
    }

    // 只有在真的需要時才清空並重建
    DOM.container.innerHTML = "";

    const div = document.createElement("div");
    div.className = `alarm-popup ${isResolved ? 'resolved' : 'active-alert'}${imageOnly ? ' image-only' : ''}`;

    if (imageOnly) {
      const alarmName = document.createElement('div');
      alarmName.className = 'alarm-name';
      alarmName.textContent = text;
      div.appendChild(alarmName);
    } else {
      const textSpan = document.createElement('span');
      textSpan.textContent = text;
      div.appendChild(textSpan);
    }

    if (!isResolved && floor) {
      const img = document.createElement("img");
      img.alt = `${floor} 樓層圖`;
      img.className = 'floor-plan-img';

      this.tryLoadImage(img, floor);
      div.appendChild(img);
    }

    DOM.container.appendChild(div);
  }

  static tryLoadImage(img, floor) {
    const formats = ['png', 'jpg', 'JPG', 'PNG'];
    let currentFormat = 0;
    
    // 對樓層名稱進行 URL 編碼，處理中文字符
    const encodedFloor = encodeURIComponent(floor);

    // 每次載入給一個序號：快速切換樓層時，舊圖晚到的結果不會蓋掉新圖
    const loadId = String(Number(img.dataset.loadId || 0) + 1);
    img.dataset.loadId = loadId;

    // 找不到圖 → 隱藏圖片，並讓警報名稱置中放大（樣式見 style.css 的 .no-floor-image）
    const setMissing = (missing) => {
      if (img.dataset.loadId !== loadId) return;
      img.style.display = missing ? 'none' : '';
      if (img.parentElement) img.parentElement.classList.toggle('no-floor-image', missing);
    };

    setMissing(false);
    img.onload = () => setMissing(false);

    const loadNext = () => {
      if (img.dataset.loadId !== loadId) return;
      if (currentFormat >= formats.length) {
        setMissing(true);
        console.warn(`樓層圖載入失敗，已嘗試所有格式: ${formats.map(f => `/FP/${floor}.${f}`).join(', ')}`);
        return;
      }

      img.src = `/FP/${encodedFloor}.${formats[currentFormat]}`;
      img.onerror = () => {
        currentFormat++;
        loadNext();
      };
    };

    loadNext();
  }
}

// 跑馬燈管理類
class MarqueeManager {
  static update(activeAlarms) {
    const marqueeContainer = document.querySelector('.marquee-container');
    const marqueeContent = document.getElementById("marqueeContent");

    if (!marqueeContainer || !marqueeContent) return;

    if (activeAlarms.length === 0) {
      // BrightSign 優化：只在實際需要隱藏時才操作
      if (marqueeContainer.style.display !== 'none') {
        marqueeContainer.style.display = 'none';
        if (marqueeContent.innerHTML !== '') {
          marqueeContent.innerHTML = '';
        }
        AppState.lastMarqueeHTML = '';
      }
      return;
    }

    // 用 DOM 建立節點，警報名稱以純文字插入，避免名稱中的 < & 等字元破版
    const item = document.createElement('div');
    item.className = 'marquee-item';
    activeAlarms.forEach(([name]) => {
      const span = document.createElement('span');
      span.className = 'active-alarm';
      span.textContent = name;
      item.appendChild(span);
    });

    const newHTML = item.outerHTML;

    // BrightSign 優化：只在內容真的改變時才更新 DOM
    if (AppState.lastMarqueeHTML !== newHTML) {
      marqueeContent.replaceChildren(item);
      AppState.lastMarqueeHTML = newHTML;
      if (marqueeContainer.style.display === 'none') {
        marqueeContainer.style.display = '';
      }
    }
  }
}

// 事件監聽器設定
function setupEventListeners() {
  // 設定按鈕事件
  DOM.settingBtn.onclick = () => SettingsModal.open();
  DOM.closeSettingsBtn.onclick = () => SettingsModal.close();

  // 模態框背景點擊關閉
  DOM.settingModal.onclick = (e) => {
    if (e.target === DOM.settingModal || e.target.classList.contains("modal-overlay")) {
      SettingsModal.close();
    }
  };

  // 保存設定按鈕
  DOM.saveSettingsBtn.onclick = () => SettingsModal.saveSettings();

  // ESC 鍵關閉模態框
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !DOM.settingModal.classList.contains('hidden')) {
      SettingsModal.close();
    }
  });

  // 防止記憶體洩漏：頁面卸載時清理
  window.addEventListener('beforeunload', () => {
    if (AppState.pollingTimer) {
      clearInterval(AppState.pollingTimer);
    }
    if (AppState.alarmRotateTimer) {
      clearInterval(AppState.alarmRotateTimer);
    }
  });
}

// 樣式注入
function injectStyles() {
  const style = document.createElement("style");
  style.textContent = `
    .success-notification, .sync-notification, .warning-notification, .error-notification {
      position: fixed;
      top: 20px;
      right: 20px;
      color: white;
      padding: 1rem 1.5rem;
      border-radius: var(--border-radius-sm);
      display: flex;
      align-items: center;
      gap: 0.5rem;
      box-shadow: var(--shadow-lg);
      z-index: 10000;
      animation: slideIn 0.3s ease-out;
    }
    
    .success-notification {
      background: var(--success-color);
    }
    
    .sync-notification {
      background: var(--primary-color);
    }

    .warning-notification {
      background: var(--warning-color, #f59e0b);
    }

    .error-notification {
      background: var(--danger-color, #ef4444);
    }
    
    .connection-banner {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      z-index: 9000;
      padding: 0.6rem 1rem;
      background: var(--warning-color, #f59e0b);
      color: #1f2937;
      font-size: 1.5rem;
      font-weight: 700;
      text-align: center;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
      animation: bannerBlink 2s ease-in-out infinite;
      pointer-events: none; /* 不擋住底下的設定按鈕 */
    }

    .connection-banner[hidden] {
      display: none;
    }

    @keyframes bannerBlink {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.75; }
    }

    .loading-indicator {
      position: fixed;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      background: rgba(0, 0, 0, 0.8);
      color: white;
      padding: 2rem;
      border-radius: 8px;
      display: flex;
      align-items: center;
      gap: 1rem;
      z-index: 10001;
    }

    .spinner {
      width: 20px;
      height: 20px;
      border: 2px solid rgba(255, 255, 255, 0.3);
      border-top: 2px solid white;
      border-radius: 50%;
      animation: spin 1s linear infinite;
    }

    @keyframes spin {
      0% { transform: rotate(0deg); }
      100% { transform: rotate(360deg); }
    }
    
    @keyframes slideIn {
      from {
        transform: translateX(100%);
        opacity: 0;
      }
      to {
        transform: translateX(0);
        opacity: 1;
      }
    }
  `;
  document.head.appendChild(style);
}

// 應用程式初始化
function initializeApp() {
  console.log("頁面初始化完成");
  socket.connect();
  setupEventListeners();
  injectStyles();
  ReactionTimer.startLagMonitor();
  AlarmManager.startPolling();
}

// 啟動應用程式
initializeApp();
