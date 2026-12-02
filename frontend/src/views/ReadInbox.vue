<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import DOMPurify from 'dompurify';
import { ContentCopyFilled, RefreshFilled } from '@vicons/material';
import { processItem } from '../utils/email-parser';
import { inboxUrl } from '../utils/inbox-link';

const apiBase = import.meta.env.VITE_API_BASE || '';
const address = ref('');
const mail = ref(null);
const offset = ref(0);
const count = ref(0);
const countdown = ref(60);
const busy = ref(false);
const error = ref('');
const copyStatus = ref('');
let activeRequest;
let clock;

/** 以隔离的文档渲染邮件正文，外部链接在新页打开且不携带查件地址。 */
const mailDocument = computed(() => {
    if (!mail.value) return '';
    const content = document.createElement('div');
    content.append(DOMPurify.sanitize(mail.value.message, {
        RETURN_DOM_FRAGMENT: true, USE_PROFILES: { html: true },
        FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'select', 'base', 'link', 'meta', 'style']
    }));
    for (const anchor of content.querySelectorAll('a[href]')) {
        if (!/^(https?:\/\/|mailto:)/i.test(anchor.getAttribute('href'))) anchor.removeAttribute('href');
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
    }
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>body{margin:0;color:#20242a;font:15px/1.6 system-ui;overflow-wrap:anywhere}img,table{max-width:100%}</style></head><body>${content.innerHTML}</body></html>`;
});

/** 替换邮件时释放 MIME 解析器为附件创建的临时 URL。 */
function disposeMail(item) {
    for (const attachment of item?.attachments ?? []) URL.revokeObjectURL(attachment.url);
}

/** 只向指定 Worker 提交当前链接的凭证，不附加浏览器已有的管理员或用户会话。 */
async function request(path, token, signal, method = 'GET') {
    const response = await fetch(apiBase + path, {
        method, signal, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { Authorization: 'Bearer ' + token }
    });
    if (response.status === 401 || response.status === 403) throw new Error('查件链接无效或已失效');
    if (!response.ok) throw new Error('读取邮件失败，请刷新重试');
    return response.json();
}

/** 读取一个页码；链接变化时中止旧请求，避免切换地址时显示上一邮箱的数据。 */
async function readPage(nextOffset = 0) {
    activeRequest?.abort();
    const controller = new AbortController();
    activeRequest = controller;
    busy.value = true;
    error.value = '';
    try {
        const fragment = new URLSearchParams(location.hash.slice(1));
        let token = fragment.get('token');
        if (!token && fragment.has('legacy')) {
            const issued = await request('/api/inbox_link', fragment.get('legacy'), controller.signal, 'POST');
            if (controller.signal.aborted) return;
            token = issued.read_token;
            history.replaceState(null, '', inboxUrl(token));
        }
        if (!token) throw new Error('查件链接缺少凭证');
        const data = await request('/open_api/shared_inbox?offset=' + nextOffset, token, controller.signal);
        if (controller.signal.aborted) return;
        if (!data.mail && nextOffset > 0 && data.count > 0) return readPage(0);
        const item = data.mail ? await processItem(data.mail) : null;
        if (controller.signal.aborted) { disposeMail(item); return; }
        disposeMail(mail.value);
        address.value = data.address;
        mail.value = item;
        count.value = data.count;
        offset.value = data.count ? nextOffset : 0;
    } catch (cause) {
        if (controller.signal.aborted) return;
        disposeMail(mail.value);
        mail.value = null;
        address.value = '';
        count.value = 0;
        error.value = cause.message;
    } finally {
        if (!controller.signal.aborted) { busy.value = false; countdown.value = 60; }
    }
}

/** 同一标签页换用不同的查件链接时，先移除旧地址、旧邮件和复制状态。 */
function openLink() {
    disposeMail(mail.value);
    mail.value = null;
    address.value = '';
    count.value = 0;
    offset.value = 0;
    copyStatus.value = '';
    readPage(0);
}

/** 复制页面显示的邮箱地址。 */
async function copyAddress() {
    try {
        await navigator.clipboard.writeText(address.value);
        copyStatus.value = '已复制邮箱地址';
    } catch {
        copyStatus.value = '请选中邮箱地址复制';
    }
}

onMounted(() => {
    openLink();
    window.addEventListener('hashchange', openLink);
    clock = window.setInterval(() => {
        if (document.hidden || busy.value || !address.value || offset.value !== 0) return;
        if (--countdown.value === 0) readPage(0);
    }, 1000);
});
onBeforeUnmount(() => {
    activeRequest?.abort();
    clearInterval(clock);
    window.removeEventListener('hashchange', openLink);
    disposeMail(mail.value);
});
</script>

<template>
    <main class="inbox" aria-label="收件箱">
        <section v-if="address" class="panel toolbar">
            <div class="address" aria-label="当前邮箱">{{ address }}</div>
            <div class="actions">
                <button class="refresh" type="button" :disabled="busy" @click="readPage(0)"><RefreshFilled aria-hidden="true" />刷新</button>
                <button type="button" @click="copyAddress"><ContentCopyFilled aria-hidden="true" />复制</button>
            </div>
            <div v-if="!offset" class="muted">{{ countdown }}秒后刷新</div>
            <span role="status" class="muted">{{ copyStatus }}</span>
        </section>
        <section class="panel messages" :aria-busy="busy">
            <div v-if="error" class="empty" role="alert">
                <span>{{ error }}</span><button type="button" @click="readPage(0)">刷新</button>
            </div>
            <div v-else-if="!address" class="empty" role="status">正在读取…</div>
            <div v-else-if="!mail" class="empty"><n-empty description="暂无邮件" /></div>
            <template v-else>
                <div v-if="count > 1" class="pager">
                    <button type="button" :disabled="busy || !offset" @click="readPage(offset - 1)">上一封</button>
                    <span>{{ offset + 1 }} / {{ count }}</span>
                    <button type="button" :disabled="busy || offset + 1 >= count" @click="readPage(offset + 1)">下一封</button>
                </div>
                <h1>{{ mail.subject }}</h1>
                <div class="sender">{{ mail.source }}</div>
                <pre v-if="mail.text && mail.message === mail.text">{{ mail.text }}</pre>
                <iframe v-else title="邮件正文" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" :srcdoc="mailDocument"></iframe>
                <div v-if="mail.attachments?.length" class="attachments">
                    <a v-for="attachment in mail.attachments" :key="attachment.id" :href="attachment.url" :download="attachment.filename">{{ attachment.filename }}</a>
                </div>
            </template>
        </section>
    </main>
</template>

<style>
* { box-sizing: border-box; }
body { margin: 0; color: #20242a; background: #fff; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
.inbox { width: min(100% - 24px, 800px); margin: 24px auto; }
.panel { background: #fafafc; border-radius: 4px; padding: 20px; }
.toolbar { text-align: center; }
.address { display: inline-block; width: min(100%, 420px); padding: 4px 10px; background: white; border: 1px solid #dedee4; border-radius: 3px; overflow-wrap: anywhere; user-select: all; }
.actions, .pager, .empty { display: flex; align-items: center; justify-content: center; gap: 10px; }
.actions { margin: 14px 0 10px; }
button { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 30px; padding: 3px 12px; font: inherit; color: inherit; background: #eeeef1; border: 0; border-radius: 3px; cursor: pointer; }
button:focus-visible, a:focus-visible { outline: 2px solid #137b44; outline-offset: 2px; }
button:disabled { opacity: .55; cursor: default; }
button svg { width: 15px; height: 15px; }
.refresh { color: #137b44; }
.muted, .sender, .pager { color: #666b73; }
.messages { margin-top: 20px; }
.empty { min-height: 72px; flex-direction: column; }
.pager { justify-content: space-between; }
h1 { margin: 12px 0 4px; font-size: 18px; overflow-wrap: anywhere; }
.sender, pre { overflow-wrap: anywhere; }
pre { white-space: pre-wrap; font: inherit; }
iframe { display: block; width: 100%; height: 55vh; border: 0; margin-top: 16px; background: white; }
.attachments { display: grid; gap: 6px; margin-top: 12px; }
@media (max-width: 520px) { .inbox { margin: 12px auto; } .panel { padding: 16px; } }
</style>
