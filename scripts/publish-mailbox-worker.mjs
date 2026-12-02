import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, EXPECTED_VERSION: expected, GITHUB_SHA: commit } = process.env;
if (!account || !token || !/^[0-9a-f-]{8,36}$/.test(expected) || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error('缺少 Cloudflare 发布凭据或版本编号');
}
const base = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers/scripts/temp-mail';
const publicOrigin = 'https://mail.laofoyepaid.com';
const auth = { Authorization: 'Bearer ' + token };

/** 读取 Cloudflare 的结构化响应。日志仅展示接口和错误码，不记录绑定值。 */
async function cloud(path, options = {}) {
    const res = await fetch(base + path, { ...options, headers: { ...auth, ...options.headers }, redirect: 'error' });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(path + ': HTTP ' + res.status + ' / ' + data.errors.map(e => e.code).join(','));
    return data.result;
}

/** 本项目生产流量只切换到一个完整版本，保留进行中的灰度发布。 */
async function activeVersion() {
    const { deployments } = await cloud('/deployments');
    const versions = deployments[0].versions;
    if (versions.length !== 1 || versions[0].percentage !== 100) throw new Error('生产环境正在分流，请核实发布范围');
    return versions[0].version_id;
}

/** 生成至少包含大小写字母、数字和符号的 40 字符随机密码。 */
function newPassword() {
    let value;
    do { value = randomBytes(30).toString('base64url'); }
    while (!/[A-Z]/.test(value) || !/[a-z]/.test(value) || !/\d/.test(value) || !/[-_]/.test(value));
    return value;
}

/** 在生产域名创建本次专用的测试邮箱，检查重试和独立查件，最后仅删除已核实的测试地址。 */
async function verifyNewMailboxes(password) {
    const domain = 'laofoyepaid.com';
    const requestIds = [randomUUID(), randomUUID()];
    const headers = { 'x-admin-auth': password };
    const options = { method: 'POST', redirect: 'error', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ domain, requestIds }) };
    const checked = [];
    try {
        const result = await fetch(publicOrigin + '/admin/batch_addresses', options);
        if (!result.ok) throw new Error('线上批量建箱失败：HTTP ' + result.status);
        const { entries } = await result.json();
        if (entries.length !== requestIds.length) throw new Error('线上建箱数量与请求不符');
        for (const [i, entry] of entries.entries()) {
            const query = new URLSearchParams({ query: entry.address, limit: '100', offset: '0' });
            const list = await fetch(publicOrigin + '/admin/address?' + query, { headers, redirect: 'error' });
            if (!list.ok) throw new Error('无法检查测试邮箱归属：HTTP ' + list.status);
            const { results } = await list.json();
            const owned = results.find(row => row.name === entry.address && row.source_meta === 'admin-batch:' + domain + ':' + requestIds[i]);
            if (!owned) throw new Error('找不到本次请求创建的测试邮箱');
            checked.push({ id: owned.id, token: entry.read_token });
        }
        for (const entry of entries) {
            const [name, actualDomain] = entry.address.split('@');
            if (!/^[a-z0-9]{6,9}$/.test(name) || !/[a-z]/.test(name) || !/\d/.test(name) || actualDomain !== domain) {
                throw new Error('线上邮箱名必须为 6 至 9 位，且同时包含小写字母和数字');
            }
            const read = await fetch(publicOrigin + '/open_api/shared_inbox', { headers: { Authorization: 'Bearer ' + entry.read_token }, redirect: 'error' });
            if (!read.ok) throw new Error('线上查件失败：HTTP ' + read.status);
            const inbox = await read.json();
            if (inbox.address !== entry.address) throw new Error('查件与本次测试邮箱不符');
        }
        const retry = await fetch(publicOrigin + '/admin/batch_addresses', options);
        if (!retry.ok || JSON.stringify((await retry.json()).entries) !== JSON.stringify(entries)) throw new Error('线上重复请求未返回同一批邮箱');
    } finally {
        for (const { id, token } of checked) {
            const removed = await fetch(publicOrigin + '/admin/delete_address/' + id, { method: 'DELETE', headers: { 'x-admin-auth': password }, redirect: 'error' });
            if (!removed.ok) throw new Error('测试邮箱清理失败：HTTP ' + removed.status);
            const expired = await fetch(publicOrigin + '/open_api/shared_inbox', { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' });
            if (expired.status !== 401) throw new Error('已删除测试邮箱的查件链接仍然有效');
        }
    }
    console.log('已在线验证两个 6 至 9 位字母数字邮箱、重复生成、独立查件和删除后的链接失效，测试邮箱已清理');
}

const original = await activeVersion();
if (!original.startsWith(expected)) throw new Error('生产版本已变化：' + original);
const current = await cloud('/versions/' + original);
const { items } = await cloud('/versions?per_page=1');
if (items[0].id !== original) throw new Error('存在更新的未部署版本，不能从它继承生产绑定');
const { bindings, script_runtime: runtime, script } = current.resources;
const adminBinding = bindings.find(b => b.name === 'ADMIN_PASSWORDS' && b.type === 'json');
if (!bindings.some(b => b.name === 'DB' && b.type === 'd1') || !bindings.some(b => b.name === 'JWT_SECRET') ||
    !adminBinding) throw new Error('生产邮箱绑定与发布清单不符');

const downloaded = await fetch(base + '/content/v2?version=' + original, { headers: auth, redirect: 'error' });
if (!downloaded.ok) throw new Error('无法核对生产包：HTTP ' + downloaded.status);
let oldBytes;
if (downloaded.headers.get('content-type')?.startsWith('multipart/form-data')) {
    const parts = await downloaded.formData();
    const entry = downloaded.headers.get('cf-entrypoint');
    const otherModules = [...parts].filter(([name, file]) => name !== entry && file.type !== 'application/source-map');
    if (otherModules.length) throw new Error('线上存在附加模块，须一起重建：' + otherModules.map(([name]) => name).join(', '));
    oldBytes = Buffer.from(await parts.get(entry).arrayBuffer());
} else {
    oldBytes = Buffer.from(await downloaded.arrayBuffer());
}
const bundle = await readFile(new URL('../worker/dist/worker.js', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
console.log('原版本', original, '原包 SHA-256', sha(oldBytes), '新包 SHA-256', sha(bundle));
console.log('绑定', bindings.map(b => b.name).join(', '), '源码', commit);
const rotateAdmin = process.env.ROTATE_ADMIN === 'true';
const passwords = rotateAdmin ? [newPassword()] : adminBinding.json;
if (!Array.isArray(passwords) || typeof passwords[0] !== 'string' || !passwords[0]) throw new Error('未能读取用于线上验证的管理员密码');
if (process.env.PUBLISH !== 'true') process.exit(0);

const metadata = {
    main_module: 'worker.js',
    compatibility_date: runtime.compatibility_date,
    compatibility_flags: runtime.compatibility_flags,
    limits: runtime.limits,
    placement: script.placement_mode === 'smart' ? { mode: 'smart' } : undefined,
    bindings: bindings.map(({ name }) => name === 'ADMIN_PASSWORDS' && rotateAdmin
        ? { name, type: 'json', json: passwords } : { name, type: 'inherit' }),
    annotations: { 'workers/message': '邮箱查件页 ' + commit.slice(0, 12), 'workers/tag': commit.slice(0, 12) },
};
const form = new FormData();
form.set('metadata', JSON.stringify(metadata));
form.set('worker.js', new Blob([bundle], { type: 'application/javascript+module' }), 'worker.js');
const upload = await cloud('/versions?bindings_inherit=strict', { method: 'POST', body: form });
if (await activeVersion() !== original) throw new Error('上传期间生产版本变化，已保留现有部署');
await cloud('/deployments', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ strategy: 'percentage', versions: [{ version_id: upload.id, percentage: 100 }] }),
});
console.log('已部署 Worker 版本', upload.id);

// 使用本次部署生效的密码验证线上管理入口和查件功能。
for (let attempt = 0; attempt < 12; attempt++) {
    const reader = await fetch(publicOrigin + '/open_api/shared_inbox', { redirect: 'error' });
    if (reader.status === 401 && await activeVersion() === upload.id) {
        const res = await fetch(publicOrigin + '/admin/address?limit=1&offset=0', {
            headers: { 'x-admin-auth': passwords[0] }, redirect: 'error'
        });
        await res.body?.cancel();
        if (!res.ok) { await delay(3000); continue; }
        await verifyNewMailboxes(passwords[0]);
        console.log('已验证查件鉴权与生产版本；管理员密码轮换：' + rotateAdmin);
        process.exit(0);
    }
    await delay(3000);
}
throw new Error('生产探测尚未通过，请核对已部署版本');
