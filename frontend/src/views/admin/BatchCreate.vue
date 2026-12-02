<script setup>
import { computed, onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useMessage } from 'naive-ui';
import { api } from '../../api';
import { inboxUrl } from '../../utils/inbox-link';

const props = defineProps({ domain: { type: String, required: true } });
const { t } = useI18n({ messages: {
    zh: { title: '批量生成邮箱', quantity: '数量', generate: '一键生成邮箱', resume: '继续生成', finish: '结束本批', copy: '复制全部', copied: '已复制', copyFailed: '请在结果框内手动复制', result: '生成结果', progress: '已生成 {done} / {total}', invalid: '请输入正整数并选择邮箱域名', incomplete: '服务器返回的数量与本批不符' },
    en: { title: 'Generate mailboxes', quantity: 'Quantity', generate: 'Generate mailboxes', resume: 'Resume', finish: 'End batch', copy: 'Copy all', copied: 'Copied', copyFailed: 'Copy the lines from the result box', result: 'Generated mailboxes', progress: '{done} / {total} generated', invalid: 'Choose a domain and enter a positive whole number', incomplete: 'The server returned an incomplete batch' }
} });
const message = useMessage();
const quantity = ref(1);
const busy = ref(false);
const interrupted = ref(false);
const total = ref(0);
const lines = ref([]);
const error = ref('');
const output = computed(() => lines.value.join('\n'));
let batchDomain = '';
let pendingIds = [];
let disposed = false;

/** 一项对应一个请求 ID；网络中断时重发相同的一组，保留已生成的结果。 */
async function generate() {
    if (busy.value) return;
    if (!interrupted.value) {
        if (!props.domain || !Number.isSafeInteger(quantity.value) || quantity.value < 1) {
            message.error(t('invalid'));
            return;
        }
        batchDomain = props.domain;
        total.value = quantity.value;
        lines.value = [];
        pendingIds = [];
    }
    busy.value = true;
    interrupted.value = false;
    error.value = '';
    try {
        while (!disposed && lines.value.length < total.value) {
            if (!pendingIds.length) {
                const count = Math.min(5, total.value - lines.value.length);
                pendingIds = Array.from({ length: count }, () => crypto.randomUUID());
            }
            const { entries } = await api.fetch('/admin/batch_addresses', {
                method: 'POST', showLoading: false, body: JSON.stringify({ domain: batchDomain, requestIds: pendingIds })
            });
            if (entries.length !== pendingIds.length) throw new Error(t('incomplete'));
            lines.value.push(...entries.map(entry => entry.address + '----' + inboxUrl(entry.read_token)));
            pendingIds = [];
        }
    } catch (cause) {
        interrupted.value = true;
        error.value = cause.message;
    } finally {
        busy.value = false;
    }
}

/** 复制当前已生成的所有行，保留四个连字符与换行。 */
async function copyAll() {
    try {
        await navigator.clipboard.writeText(output.value);
        message.success(t('copied'));
    } catch {
        message.error(t('copyFailed'));
    }
}

onBeforeUnmount(() => { disposed = true; });
</script>

<template>
    <n-card :title="t('title')" :bordered="false" embedded>
        <n-form-item-row :label="t('quantity')">
            <n-input-number v-model:value="quantity" :min="1" :precision="0" :disabled="busy || interrupted" style="width: 100%" />
        </n-form-item-row>
        <n-button type="primary" block :loading="busy" :disabled="!domain || busy" @click="generate">
            {{ t(interrupted ? 'resume' : 'generate') }}
        </n-button>
        <div v-if="total" class="batch-status" role="status">{{ t('progress', { done: lines.length, total }) }}</div>
        <p v-if="error" role="alert">{{ error }}</p>
        <n-button v-if="interrupted" text @click="interrupted = false; error = ''">{{ t('finish') }}</n-button>
        <template v-if="lines.length">
            <n-input type="textarea" readonly :aria-label="t('result')" :value="output" :autosize="{ minRows: 3, maxRows: 12 }" />
            <n-button class="copy" secondary @click="copyAll">{{ t('copy') }}</n-button>
        </template>
    </n-card>
</template>

<style scoped>
.batch-status, .copy { margin: 12px 0 8px; }
</style>
