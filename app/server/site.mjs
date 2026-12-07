import { readFileSync } from 'node:fs';
import { forbiddenHits } from './rules/index.mjs';

const defaults = { entity_name: '【主体名称待法务确认】', phone: '400-000-0000（占位）', service_hours: '服务时间待确认', qr_path: '', privacy_version: 'v1.1-stage1' };
export function loadSite(path = new URL('../config/site.json', import.meta.url), logger = console.warn) {
  let input;
  try { input = JSON.parse(readFileSync(path, 'utf8')); } catch { logger('运营配置无法读取，使用默认占位'); return { ...defaults }; }
  const result = { ...defaults };
  for (const key of Object.keys(defaults)) {
    const text = input?.[key];
    if (typeof text !== 'string' || text.length > 200 || forbiddenHits(text).length) { logger('运营配置含无效字段，使用默认占位'); continue; }
    if (key === 'qr_path' && text && !/^\/assets\/[a-zA-Z0-9_-]+\.(png|jpe?g|webp|svg)$/.test(text)) { logger('二维码须为本地 assets 图片路径'); continue; }
    if (key === 'phone' && !/^[\d+()（） -]+(?:（占位）)?$/.test(text)) { logger('电话格式有误，使用默认占位'); continue; }
    if (text || key === 'qr_path') result[key] = text;
  }
  return result;
}
