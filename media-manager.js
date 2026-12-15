// 輪播媒體管理：清單、上傳、刪除、排序
//
// 檔案規則：public/media/ 裡以「數字.副檔名」命名的檔案就是輪播項目，依數字順序播放。
// 每次上傳、刪除、排序後都會重新編號為 1、2、3…，並把使用者看得懂的原始檔名
// 記在 .labels.json（點開頭的檔案不會被網站公開）。

import fs from "fs";
import path from "path";
import crypto from "crypto";

export const SUPPORTED_TYPES = new Map([
  ['jpg', 'image'], ['jpeg', 'image'], ['png', 'image'], ['gif', 'image'],
  ['svg', 'image'], ['webp', 'image'], ['bmp', 'image'],
  ['mp4', 'video'], ['webm', 'video'], ['ogg', 'video'],
  ['pdf', 'pdf']
]);

export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 單檔上限 2 GB

const MEDIA_NAME = /^(\d+)\.([A-Za-z0-9]+)$/;
const LABELS_FILE = '.labels.json';
const SETTINGS_FILE = '.carousel.json';
const MAX_LABEL_LENGTH = 200;

// 播放速度（秒）：圖片每張、PDF 每頁停留多久；影片一律播完
export const DEFAULT_SETTINGS = { imageSeconds: 5, pdfPageSeconds: 5 };
export const SECONDS_RANGE = { min: 1, max: 600 };

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function setupMediaRoutes(app, { mediaDirectory, onChange, onSettingsChange, logger }) {
  const resolveInMedia = name => path.join(mediaDirectory, name);

  // 所有會改動檔案的操作依序執行，避免同時上傳時拿到相同編號
  let queue = Promise.resolve();
  const exclusive = task => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };

  async function listMedia() {
    await fs.promises.mkdir(mediaDirectory, { recursive: true });
    const entries = await fs.promises.readdir(mediaDirectory, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = MEDIA_NAME.exec(entry.name);
      if (!match) continue;
      const type = SUPPORTED_TYPES.get(match[2].toLowerCase());
      if (!type) continue;
      const stats = await fs.promises.stat(resolveInMedia(entry.name));
      items.push({ number: Number(match[1]), name: entry.name, type, size: stats.size, mtimeMs: stats.mtimeMs });
    }
    return items.sort((a, b) => a.number - b.number || a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  async function readLabels() {
    try {
      const data = JSON.parse(await fs.promises.readFile(resolveInMedia(LABELS_FILE), 'utf8'));
      return data && typeof data === 'object' ? data : {};
    } catch {
      return {};
    }
  }

  async function writeLabels(labels) {
    const target = resolveInMedia(LABELS_FILE);
    const temp = `${target}.${crypto.randomUUID()}.tmp`;
    await fs.promises.writeFile(temp, JSON.stringify(labels, null, 2), 'utf8');
    await fs.promises.rename(temp, target);
  }

  async function readSettings() {
    try {
      const data = JSON.parse(await fs.promises.readFile(resolveInMedia(SETTINGS_FILE), 'utf8'));
      const settings = { ...DEFAULT_SETTINGS };
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        const value = Number(data?.[key]);
        if (Number.isInteger(value) && value >= SECONDS_RANGE.min && value <= SECONDS_RANGE.max) settings[key] = value;
      }
      return settings;
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  async function writeSettings(settings) {
    await fs.promises.mkdir(mediaDirectory, { recursive: true });
    const target = resolveInMedia(SETTINGS_FILE);
    const temp = `${target}.${crypto.randomUUID()}.tmp`;
    await fs.promises.writeFile(temp, JSON.stringify(settings, null, 2), 'utf8');
    await fs.promises.rename(temp, target);
  }

  // 依指定順序重新命名為 1.ext、2.ext…（先改成暫存名再改回，避免互相覆蓋）
  async function applyOrder(names) {
    const labels = await readLabels();
    const finalNames = names.map((name, i) => `${i + 1}${path.extname(name)}`);
    const unchanged = names.every((name, i) => name === finalNames[i]);

    if (!unchanged) {
      const token = crypto.randomUUID().slice(0, 8);
      const temps = [];
      for (const [i, name] of names.entries()) {
        const temp = `.reorder-${token}-${i}${path.extname(name)}`;
        await fs.promises.rename(resolveInMedia(name), resolveInMedia(temp));
        temps.push(temp);
      }
      for (const [i, temp] of temps.entries()) {
        await fs.promises.rename(resolveInMedia(temp), resolveInMedia(finalNames[i]));
      }
    }

    // 沒有原始檔名紀錄的檔案（例如直接放進資料夾的），用改名前的檔名當名稱，才不會改名後認不出來
    const newLabels = {};
    names.forEach((name, i) => {
      newLabels[finalNames[i]] = labels[name] || name;
    });
    await writeLabels(newLabels);
    return finalNames;
  }

  // 啟動時清理：中斷的上傳暫存檔刪除；排序到一半中斷的檔案接回清單最後
  async function recoverInterruptedOperations() {
    try {
      await fs.promises.mkdir(mediaDirectory, { recursive: true });
      const names = await fs.promises.readdir(mediaDirectory);
      const orphans = names.filter(name => /^\.reorder-[0-9a-f]+-\d+\.[A-Za-z0-9]+$/.test(name)).sort();
      for (const name of names.filter(name => /^\.upload-.+\.part$/.test(name))) {
        await fs.promises.unlink(resolveInMedia(name)).catch(() => {});
      }
      if (orphans.length > 0) {
        const items = await listMedia();
        let next = (items.at(-1)?.number || 0) + 1;
        for (const orphan of orphans) {
          await fs.promises.rename(resolveInMedia(orphan), resolveInMedia(`${next++}${path.extname(orphan)}`));
        }
        logger.warn('已救回上次排序中斷的媒體檔案', { count: orphans.length });
      }
    } catch (error) {
      logger.error('檢查媒體資料夾失敗', error);
    }
  }

  function sendError(res, error, fallback) {
    if (error instanceof HttpError) {
      return res.status(error.status).json({ success: false, error: error.message });
    }
    logger.error(fallback, error);
    return res.status(500).json({ success: false, error: fallback });
  }

  // 接收上傳的檔案內容（串流寫入磁碟，大型影片也不會佔用大量記憶體）
  function receiveUpload(req, tempPath) {
    return new Promise((resolve, reject) => {
      let received = 0;
      let settled = false;
      const out = fs.createWriteStream(tempPath);
      const fail = error => {
        if (settled) return;
        settled = true;
        req.unpipe(out);
        out.destroy();
        req.resume(); // 把剩下的資料讀掉，連線才能正常回應
        reject(error);
      };

      req.on('data', chunk => {
        received += chunk.length;
        if (received > MAX_UPLOAD_BYTES) {
          fail(new HttpError(413, '檔案太大，單檔上限為 2 GB'));
        }
      });
      req.on('aborted', () => fail(new HttpError(400, '上傳中斷')));
      req.on('error', fail);
      out.on('error', error => fail(error.code === 'ENOSPC'
        ? new HttpError(507, '伺服器磁碟空間不足')
        : error));
      out.on('finish', () => {
        if (settled) return;
        settled = true;
        resolve(received);
      });
      req.pipe(out);
    });
  }

  recoverInterruptedOperations();

  // 媒體清單（看板與管理頁共用）
  app.get('/api/media', async (req, res) => {
    try {
      const [items, labels, settings] = await Promise.all([listMedia(), readLabels(), readSettings()]);
      res.setHeader('Cache-Control', 'no-cache');
      res.json({
        settings,
        media: items.map(item => ({
          number: item.number,
          name: item.name,
          type: item.type,
          size: item.size,
          label: labels[item.name] || item.name,
          url: `/media/${encodeURIComponent(item.name)}?v=${item.size}-${Math.floor(item.mtimeMs)}`
        }))
      });
    } catch (error) {
      sendError(res, error, '無法讀取輪播媒體清單');
    }
  });

  // 上傳：POST /api/media?filename=原始檔名，內容直接放在 request body，加到清單最後
  app.post('/api/media', async (req, res) => {
    const original = String(req.query.filename || '').trim().slice(0, MAX_LABEL_LENGTH);
    const ext = path.extname(original).slice(1).toLowerCase();
    const tempPath = resolveInMedia(`.upload-${crypto.randomUUID()}.part`);

    try {
      if (!SUPPORTED_TYPES.has(ext)) {
        const allowed = [...SUPPORTED_TYPES.keys()].join('、');
        throw new HttpError(400, `不支援的檔案格式「.${ext || '（無副檔名）'}」，可上傳：${allowed}`);
      }
      if (Number(req.headers['content-length']) > MAX_UPLOAD_BYTES) {
        throw new HttpError(413, '檔案太大，單檔上限為 2 GB');
      }

      await fs.promises.mkdir(mediaDirectory, { recursive: true });
      const received = await receiveUpload(req, tempPath);
      if (received === 0) throw new HttpError(400, '檔案是空的');

      const name = await exclusive(async () => {
        const items = await listMedia();
        const finalName = `${(items.at(-1)?.number || 0) + 1}.${ext}`;
        await fs.promises.rename(tempPath, resolveInMedia(finalName));
        const labels = await readLabels();
        labels[finalName] = original;
        await writeLabels(labels);
        return finalName;
      });

      logger.info('已上傳輪播媒體', { name, label: original, bytes: received });
      onChange();
      res.json({ success: true, name });
    } catch (error) {
      await fs.promises.unlink(tempPath).catch(() => {});
      sendError(res, error, '上傳失敗');
    }
  });

  // 刪除：DELETE /api/media/3.png，刪除後其餘項目重新編號
  app.delete('/api/media/:name', async (req, res) => {
    const name = req.params.name;
    try {
      if (!MEDIA_NAME.test(name)) throw new HttpError(400, '檔名格式不正確');

      const label = await exclusive(async () => {
        const items = await listMedia();
        if (!items.some(item => item.name === name)) throw new HttpError(404, '找不到這個媒體，可能已被刪除');
        const labels = await readLabels();
        const deletedLabel = labels[name] || name;
        await fs.promises.unlink(resolveInMedia(name));
        delete labels[name];
        await writeLabels(labels);
        await applyOrder(items.filter(item => item.name !== name).map(item => item.name));
        return deletedLabel;
      });

      logger.info('已刪除輪播媒體', { name, label });
      onChange();
      res.json({ success: true });
    } catch (error) {
      sendError(res, error, '刪除失敗');
    }
  });

  // 播放速度：GET / PUT /api/media/settings，body 為 { imageSeconds, pdfPageSeconds }
  app.get('/api/media/settings', async (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.json({ settings: await readSettings(), range: SECONDS_RANGE });
  });

  app.put('/api/media/settings', async (req, res) => {
    try {
      const body = req.body || {};
      const settings = await readSettings();
      for (const [key, label] of [['imageSeconds', '圖片停留秒數'], ['pdfPageSeconds', 'PDF 每頁秒數']]) {
        if (body[key] === undefined) continue;
        const value = Number(body[key]);
        if (!Number.isInteger(value) || value < SECONDS_RANGE.min || value > SECONDS_RANGE.max) {
          throw new HttpError(400, `${label}必須是 ${SECONDS_RANGE.min}～${SECONDS_RANGE.max} 的整數`);
        }
        settings[key] = value;
      }
      await exclusive(() => writeSettings(settings));
      logger.info('已更新播放速度', settings);
      onSettingsChange?.(settings);
      res.json({ success: true, settings });
    } catch (error) {
      sendError(res, error, '儲存播放速度失敗');
    }
  });

  // 排序：PUT /api/media/order，body 為 { order: ["2.png", "1.pdf", ...] }（必須包含目前所有項目）
  app.put('/api/media/order', async (req, res) => {
    const order = req.body?.order;
    try {
      if (!Array.isArray(order) || order.some(name => typeof name !== 'string')) {
        throw new HttpError(400, '排序資料格式不正確');
      }

      await exclusive(async () => {
        const current = (await listMedia()).map(item => item.name);
        const sameSet = order.length === current.length &&
          new Set(order).size === order.length &&
          order.every(name => current.includes(name));
        if (!sameSet) throw new HttpError(409, '媒體清單已經被其他人改變，請重新整理後再排序');
        await applyOrder(order);
      });

      logger.info('已更新輪播順序', { count: order.length });
      onChange();
      res.json({ success: true });
    } catch (error) {
      sendError(res, error, '排序失敗');
    }
  });
}
