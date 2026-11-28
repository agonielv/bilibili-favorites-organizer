import { ApiError } from './request.js';
import { normalizeMedia } from './planner.js';
const SINGLE_PAGE_PROBE_LIMIT = 20;
const ROOT = 'https://api.bilibili.com/x/v3/fav/';
class ShortPageError extends Error {
  constructor(folder, page, size, result) {
    super(`收藏夹“${folder.title}”第 ${page} 页分页读取不完整（返回 ${result.items.length} 条，每页 ${size} 条），已停止读取。`);
    this.size = size;
    this.result = result;
  }
}
export class BiliClient {
  constructor(queue, checkSession) { this.queue = queue; this.checkSession = checkSession; this.pageSize = 100; }
  async request(path, { params, form } = {}) {
    const url = ROOT + path + (params ? '?' + new URLSearchParams(params) : '');
    const action = () => this.queue.request(url, async () => {
      const session = await this.checkSession();
      if (form) return { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' }, body: new URLSearchParams({ ...form, csrf: session.csrf, ...(form.csrf_token !== undefined ? { csrf_token: session.csrf } : {}) }).toString() };
      return { method: 'GET', headers: { Accept: 'application/json' } };
    });
    return form ? action() : this.queue.read(action);
  }
  async folders(uid) {
    if (!uid) uid = (await this.checkSession()).uid;
    const data = await this.request('folder/created/list-all', { params: { up_mid: uid, type: '2', rid: '0' } });
    if (data?.list === null || (data && Number(data.count) === 0 && !data.list)) return [];
    if (!Array.isArray(data?.list)) throw new Error('收藏夹列表返回格式异常，请稍后重试。');
    if (data.list.some(f => !/^\d+$/.test(String(f.id)) || !f.id)) throw new Error('收藏夹 ID 返回异常。');
    return data.list.map(f => ({ id: String(f.id), title: String(f.title), count: Number(f.media_count) || 0 }));
  }
  async page(folder, pn = 1, requested = this.pageSize) {
    let data;
    try {
      data = await this.request('resource/list', { params: { media_id: folder.id, pn: String(pn), ps: String(requested), keyword: '', order: 'mtime', type: '0', tid: '0', platform: 'web' } });
    } catch (error) {
      if (pn !== 1 || requested <= 20 || !error.rejected || error.code !== -400 || error.rateLimited) throw error;
      this.pageSize = 20;
      return this.page(folder, 1);
    }
    const count = Number(data?.info?.media_count);
    if (!data?.info || !Number.isInteger(count) || count < 0 || (data.medias != null && !Array.isArray(data.medias))) throw new Error(`收藏夹“${folder.title}”返回数据异常，已停止读取。`);
    const length = (data.medias || []).length;
    const more = data.has_more === true || data.has_more === 1 || data.has_more === '1';
    if (length > requested) throw new Error('接口返回的分页大小异常，已停止读取。');
    const result = { items: (data.medias || []).map(media => normalizeMedia(media, folder)), count, more, pageSize: requested };
    if (length > 0 && length < requested && (more || (pn - 1) * requested + length < count)) {
      if (pn !== 1) throw new ShortPageError(folder, pn, requested, result);
      // A server may silently clamp ps=100 to 20. Continue at the observed size
      // so pn=2 starts exactly after the records already read, never at offset 100.
      result.pageSize = length;
      if (requested === this.pageSize) this.pageSize = length;
    }
    return result;
  }
  inspect(folder) { return this.page(folder); }
  async resources(folder, onPage = () => {}) {
    try {
      return await this.#readResources(folder, onPage, this.pageSize);
    } catch (error) {
      if (!(error instanceof ShortPageError) || error.size <= 1) throw error;
      // Offsets depend on page size. Discard the first scan and restart at page 1.
      const smaller = Math.min(20, Math.floor(error.size / 2));
      return this.#readResources(folder, onPage, smaller, SINGLE_PAGE_PROBE_LIMIT);
    }
  }
  async #recoverPage(folder, pn, expected, error) {
    const { result, size } = error;
    if (result.count !== expected) throw error;
    const start = (pn - 1) * size;
    const end = Math.min(start + size, expected);
    const items = [];
    let matched = 0;
    for (let offset = start; offset < end; offset++) {
      const single = await this.page(folder, offset + 1, 1);
      if (single.count !== expected) throw error;
      if (single.items.length !== 1) throw new Error(`${error.message}逐条核对时，接口仍未返回第 ${offset + 1} 条位置的视频。`, { cause: error });
      const item = single.items[0];
      if (item.id === result.items[matched]?.id) matched++;
      items.push(item);
    }
    if (matched !== result.items.length) throw error;
    return { ...result, items };
  }
  async #readResources(folder, onPage, size, probeBudget = 0) {
    const items = [], seen = new Set();
    let expected = null;
    for (let pn = 1; pn <= 1000; pn++) {
      let page;
      try {
        page = await this.page(folder, pn, size);
        if (!page.items.length && items.length < page.count) {
          throw new ShortPageError(folder, pn, page.pageSize, page);
        }
      } catch (error) {
        if (!(error instanceof ShortPageError) || expected !== error.result.count) throw error;
        const slots = Math.min(error.size, expected - (pn - 1) * error.size);
        if (slots <= 0 || slots > probeBudget) throw error;
        probeBudget -= slots;
        page = await this.#recoverPage(folder, pn, expected, error);
      }
      size = page.pageSize;
      if (expected !== null && expected !== page.count) throw new Error(`收藏夹“${folder.title}”在读取期间发生变化，请重新生成预览。`);
      expected = page.count;
      for (const item of page.items) {
        const key = `${item.id}:${item.type}`;
        if (seen.has(key)) throw new Error(`收藏夹“${folder.title}”第 ${pn} 页出现分页重复，请重新读取。`);
        seen.add(key);
        items.push(item);
      }
      onPage({ folder, page: pn, read: items.length, expected });
      if (!page.more && items.length === expected) return items;
      if (!page.items.length || items.length > expected) throw new Error(`收藏夹“${folder.title}”分页重复或读取不完整（${items.length}/${expected}），已停止执行。`);
    }
    throw new Error('分页超过读取上限，已停止执行。');
  }
  async snapshot(folders, onPage) {
    const items = [];
    for (const folder of folders) items.push(...await this.resources(folder, onPage));
    return items;
  }
  async folderInfo(folder) {
    const data = await this.request('folder/info', { params: { media_id: String(folder.id) } });
    const info = data?.info || data;
    const attrPrivacy = Number.isInteger(info?.attr) && info.attr >= 0 ? String(info.attr & 1) : null;
    const privacy = ['0','1'].includes(String(info?.privacy)) ? String(info.privacy) : attrPrivacy;
    if (String(info?.id) !== String(folder.id) || typeof info?.title !== 'string' || !info.title.trim() ||
      typeof info.intro !== 'string' || typeof info.cover !== 'string' || privacy === null || (attrPrivacy !== null && privacy !== attrPrivacy)) {
      throw new Error(`收藏夹“${folder.title || folder.id}”的名称或设置返回不完整，无法安全改名。`);
    }
    return { id: String(info.id), title: info.title, intro: info.intro, cover: info.cover, privacy };
  }
  rename(folder, title, metadata) {
    if (String(metadata?.id) !== String(folder.id) || metadata?.title !== folder.title ||
      typeof metadata.intro !== 'string' || typeof metadata.cover !== 'string' || !['0','1'].includes(metadata.privacy)) throw new Error('收藏夹改名设置不完整，已停止。');
    if (!String(title).trim() || Array.from(title).length > 20 || /[\u0000-\u001f]/.test(title)) throw new Error('收藏夹名称应为 1–20 个字符，不能包含控制字符。');
    return this.request('folder/edit', { form: { media_id: String(folder.id), title, intro: metadata.intro,
      cover: metadata.cover, privacy: metadata.privacy, platform: 'web' } });
  }
  async create(title, privacy) {
    const base = { title, privacy: privacy === 'private' ? '1' : '0' };
    const payloads = [base, { ...base, csrf_token: '', platform: 'web', jsonp: 'jsonp' }, { ...base, intro: '', cover: '' }];
    let last;
    for (const form of payloads) {
      try {
        const data = await this.request('folder/add', { form });
        if (!data?.id || !/^\d+$/.test(String(data.id))) throw new ApiError('收藏夹创建返回异常，可能已经创建，请核对后再试。', { ambiguousWrite: true });
        return { id: String(data.id), title };
      } catch (error) {
        last = error;
        // Only explicit rejections known to need alternate form fields may retry.
        if (!error.rejected || ![-112, -400].includes(error.code)) throw error;
      }
    }
    throw last;
  }
  cleanInvalid(folder) {
    return this.request('resource/clean', { form: { media_id: folder.id } });
  }
  move(operation, targetId) {
    return this.request('resource/move', { form: { src_media_id: operation.sourceId, tar_media_id: targetId,
      resources: operation.items.map(item => `${item.id}:${item.type}`).join(','), platform: 'web' } });
  }
}
