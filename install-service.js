import { Service } from 'node-windows';
import path from 'path';
import fs from 'fs';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 建立新的服務實例
const svc = new Service({
  name: 'WebAccess Server',
  description: 'WebAccess 監控系統服務',
  script: path.join(__dirname, 'server.js'),
  nodeOptions: [
    '--max_old_space_size=4096'
  ],
  workingDirectory: __dirname
  //, allowServiceLogon: true // 允許服務登入
});

// 監聽安裝事件
svc.on('install', function() {
  console.log('✅ 服務安裝成功！');
  console.log('服務名稱：WebAccess Server');
  console.log('現在啟動服務...');
  svc.start();
});

svc.on('start', function() {
  console.log('🚀 服務已啟動！');
  console.log('您的 WebAccess Server 現在已經在背景執行中，並且會在系統重新開機後自動啟動。');
  console.log('可以透過 Windows 服務管理員查看服務狀態。');
});

svc.on('alreadyinstalled', function() {
  console.log('⚠️  服務已經安裝過了。');
  console.log('如果需要重新安裝，請先執行 uninstall-service.js');
});

svc.on('error', function(error) {
  console.error('❌ 安裝服務時發生錯誤：', error);
});

// 檢查 Windows 是否真的有註冊這個服務
function isServiceRegistered(serviceName) {
  try {
    execFileSync('sc', ['query', serviceName], { stdio: 'ignore' });
    return true;
  } catch (error) {
    // 1060 = 指定的服務不存在；其他錯誤無法判斷，當作已註冊，避免誤刪
    return error.status !== 1060;
  }
}

// node-windows 只看 daemon 資料夾裡有沒有 .exe 和 .xml 來判斷「已安裝」。
// 如果這些檔案是從別台電腦複製過來的，這台電腦其實沒有註冊服務，安裝會被直接跳過。
// 這種情況先移除殘留的服務檔（日誌不動），再正常安裝。
const daemonDir = path.join(__dirname, 'daemon');
const staleFiles = [`${svc.id}.exe`, `${svc.id}.exe.config`, `${svc.id}.xml`]
  .map(name => path.join(daemonDir, name))
  .filter(file => fs.existsSync(file));

if (staleFiles.length > 0 && !isServiceRegistered(`${svc.id}.exe`)) {
  console.log('⚠️  daemon 資料夾裡有服務檔案，但這台電腦並沒有註冊此服務（可能是從別台電腦複製過來的）。');
  console.log('   先移除這些殘留檔案再重新安裝：');
  for (const file of staleFiles) {
    fs.unlinkSync(file);
    console.log('   - 已移除 ' + file);
  }
}

// 安裝服務
console.log('🔄 正在安裝 WebAccess Server 服務...');
console.log('請確保以系統管理員權限執行此腳本！');
svc.install();
