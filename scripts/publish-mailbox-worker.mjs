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
    const names = requestIds.map(id => id.replaceAll('-', '').slice(0, 24) + '@' + domain);
    const options = { method: 'POST', redirect: 'error', headers: { 'x-admin-auth': password, 'Content-Type': 'application/json' }, body: JSON.stringify({ domain, requestIds }) };
    const checked = [];
    try {
        const result = await fetch(publicOrigin + '/admin/batch_addresses', options);
        if (!result.ok) throw new Error('线上批量建箱失败：HTTP ' + result.status);
        const { entries } = await result.json();
        if (entries.length !== names.length) throw new Error('线上建箱数量与请求不符');
        for (const [i, entry] of entries.entries()) {
            if (entry.address !== names[i]) throw new Error('返回的邮箱与本次请求不符');
            const read = await fetch(publicOrigin + '/open_api/shared_inbox', { headers: { Authorization: 'Bearer ' + entry.read_token }, redirect: 'error' });
            if (!read.ok) throw new Error('线上查件失败：HTTP ' + read.status);
            const inbox = await read.json();
            const claims = JSON.parse(Buffer.from(entry.read_token.split('.')[1], 'base64url').toString());
            if (inbox.address !== names[i] || claims.mailbox !== names[i] || !/^[1-9]\d*$/.test(claims.sub)) throw new Error('查件与本次测试邮箱不符');
            checked.push({ id: claims.sub, token: entry.read_token });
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
    console.log('已在线验证两个独立邮箱、重复生成、查件和删除后的链接失效，测试邮箱已清理');
}

const original = await activeVersion();
if (!original.startsWith(expected)) throw new Error('生产版本已变化：' + original);
const current = await cloud('/versions/' + original);
const { items } = await cloud('/versions?per_page=1');
if (items[0].id !== original) throw new Error('存在更新的未部署版本，不能从它继承生产绑定');
const { bindings, script_runtime: runtime, script } = current.resources;
if (!bindings.some(b => b.name === 'DB' && b.type === 'd1') || !bindings.some(b => b.name === 'JWT_SECRET') ||
    !bindings.some(b => b.name === 'ADMIN_PASSWORDS' && b.type === 'json')) throw new Error('生产邮箱绑定与发布清单不符');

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
if (process.env.PUBLISH !== 'true') process.exit(0);

const password = process.env.ROTATE_ADMIN === 'true' ? newPassword() : null;
const metadata = {
    main_module: 'worker.js',
    compatibility_date: runtime.compatibility_date,
    compatibility_flags: runtime.compatibility_flags,
    limits: runtime.limits,
    placement: script.placement_mode === 'smart' ? { mode: 'smart' } : undefined,
    bindings: bindings.map(({ name }) => name === 'ADMIN_PASSWORDS' && password
        ? { name, type: 'json', json: [password] } : { name, type: 'inherit' }),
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

// 验证真实入口已经运行新代码，且轮换后的密码可通过管理员认证。
for (let attempt = 0; attempt < 12; attempt++) {
    const reader = await fetch(publicOrigin + '/open_api/shared_inbox', { redirect: 'error' });
    if (reader.status === 401 && await activeVersion() === upload.id) {
        if (password) {
            const res = await fetch(publicOrigin + '/admin/address?limit=1&offset=0', {
                headers: { 'x-admin-auth': password }, redirect: 'error'
            });
            await res.body?.cancel();
            if (!res.ok) { await delay(3000); continue; }
            await verifyNewMailboxes(password);
        }
        console.log('已验证查件鉴权与生产版本；管理员密码轮换：' + Boolean(password));
        process.exit(0);
    }
    await delay(3000);
}
throw new Error('生产探测尚未通过，请核对已部署版本');
