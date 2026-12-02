import { Context, Hono } from 'hono';
import { Jwt } from 'hono/utils/jwt';
import { newAddress } from './common';
import { resolveRawEmailRow } from './gzip';
import { RawMailRow } from './models';

const encoder = new TextEncoder();
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Mailbox = { id: number, name: string };

/** 从部署密钥派生专用的查件签名密钥，确保查件凭证只能用于读邮件。 */
async function inboxKey(secret: string): Promise<CryptoKey> {
    const root = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode('cloudflare_temp_email/inbox-read/v1') },
        root, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']
    );
}

/** 签发绑定数据库地址 ID 和完整邮箱名的查件凭证。 */
export async function issueInboxToken(secret: string, id: number, address: string): Promise<string> {
    return Jwt.sign({ sub: String(id), mailbox: address }, await inboxKey(secret), 'HS256');
}

/** 使用管理员的原有建号流程。重复提交同一项时，凭原请求标记取回该地址。 */
async function createBatchMailbox(c: Context<HonoCustomType>, domain: string, requestId: string): Promise<Mailbox> {
    const sourceMeta = 'admin-batch:' + domain + ':' + requestId;
    const previous = await c.env.DB.prepare('SELECT id, name FROM address WHERE source_meta = ?')
        .bind(sourceMeta).first<Mailbox>();
    if (previous) return previous;
    try {
        const result = await newAddress(c, {
            name: requestId.replaceAll('-', '').slice(0, 24), domain, enablePrefix: false,
            checkLengthByConfig: false, checkAllowDomains: false, enableCheckNameRegex: false, sourceMeta
        });
        return { id: result.address_id, name: result.address };
    } catch (error) {
        // 并发重试可能恰好在首次插入后到达；只认同一域名、同一请求创建的记录。
        const committed = await c.env.DB.prepare('SELECT id, name FROM address WHERE source_meta = ?')
            .bind(sourceMeta).first<Mailbox>();
        if (committed) return committed;
        throw error;
    }
}

export const inboxApi = new Hono<HonoCustomType>();

/** 每次处理最多五个地址，以便在 D1 单次请求额度内分批完成并恢复中断的操作。 */
inboxApi.post('/admin/batch_addresses', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const { domain, requestIds } = await c.req.json();
    if (typeof domain !== 'string' || !domain.trim() || domain.length > 253 ||
        !Array.isArray(requestIds) || requestIds.length < 1 || requestIds.length > 5 ||
        requestIds.some(id => typeof id !== 'string' || !requestIdPattern.test(id)) ||
        new Set(requestIds).size !== requestIds.length) {
        return c.text('邮箱域名或批次参数无效', 400);
    }
    const entries = [];
    for (const requestId of requestIds) {
        const mailbox = await createBatchMailbox(c, domain.trim().toLowerCase(), requestId);
        entries.push({ address: mailbox.name, read_token: await issueInboxToken(c.env.JWT_SECRET, mailbox.id, mailbox.name) });
    }
    return c.json({ entries });
});

/** 将已有的邮箱登录凭证换成只读链接，兼容旧版本签发的无地址 ID 凭证。 */
inboxApi.post('/api/inbox_link', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const { address, address_id } = c.get('jwtPayload');
    if (typeof address !== 'string') return c.text('邮箱凭证无效', 401);
    const mailbox = await c.env.DB.prepare('SELECT id, name FROM address WHERE name = ?')
        .bind(address).first<Mailbox>();
    if (!mailbox || (address_id != null && mailbox.id !== address_id)) return c.text('邮箱凭证无效', 401);
    return c.json({ read_token: await issueInboxToken(c.env.JWT_SECRET, mailbox.id, mailbox.name) });
});

/** 仅接受查件密钥签发的凭证，每次从凭证指定的邮箱读取一封邮件。 */
inboxApi.get('/open_api/shared_inbox', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const token = c.req.header('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
    if (!token) return c.text('查件链接无效', 401);
    let claims;
    try {
        claims = await Jwt.verify(token, await inboxKey(c.env.JWT_SECRET), 'HS256');
    } catch {
        return c.text('查件链接无效', 401);
    }
    const id = Number(claims.sub);
    const name = claims.mailbox;
    if (!Number.isSafeInteger(id) || id < 1 || typeof name !== 'string') return c.text('查件链接无效', 401);
    const offset = Number(c.req.query('offset') ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) return c.text('邮件页码无效', 400);
    const [addresses, mails] = await c.env.DB.batch([
        c.env.DB.prepare('SELECT a.name, (SELECT COUNT(*) FROM raw_mails WHERE address = a.name) AS total FROM address a WHERE a.id = ? AND a.name = ?').bind(id, name),
        c.env.DB.prepare('SELECT m.* FROM address a JOIN raw_mails m ON m.address = a.name WHERE a.id = ? AND a.name = ? ORDER BY m.id DESC LIMIT 1 OFFSET ?').bind(id, name, offset)
    ]);
    const mailbox = addresses.results[0];
    if (!mailbox) return c.text('查件链接已失效', 401);
    const mail = mails.results[0] as RawMailRow | undefined;
    return c.json({ address: mailbox.name, count: mailbox.total, mail: mail ? await resolveRawEmailRow(mail) : null });
});
