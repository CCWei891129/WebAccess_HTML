import { Service } from 'node-windows';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 建立服務實例（必須與安裝時相同的配置）
const svc = new Service({
  name: 'WebAccess Server',
  description: '盛瀚建設 WebAccess 監控系統服務',
  script: path.join(__dirname, 'server.js')
});

// 監聽卸載事件
svc.on('uninstall', function() {
  console.log('✅ 服務卸載成功！');
  console.log('WebAccess Server 服務已從系統中移除。');
});

svc.on('doesnotexist', function() {
  console.log('⚠️  服務不存在，無需卸載。');
});

svc.on('error', function(error) {
  console.error('❌ 卸載服務時發生錯誤：', error);
});

// 卸載服務
console.log('🔄 正在卸載 WebAccess Server 服務...');
console.log('請確保以系統管理員權限執行此腳本！');
svc.uninstall();
