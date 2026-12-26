import { DatabaseSync } from 'node:sqlite';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { conversationRecordId } from "../../archive.js";
import { speakerIdentity } from "../shared/identity.js";
import { replyMessages, replyText, wechatSendTool } from "./messages.js";
const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] };
/** The existing adapter owns all sending; a claim survives disconnects until its receipt is recorded. */
export function createWechatSending(deps) {
    const db = new DatabaseSync(deps.file);
    db.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS binding (accountId TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, messageId TEXT NOT NULL,
      status TEXT NOT NULL, body TEXT NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0, error TEXT);
    CREATE INDEX IF NOT EXISTS queueOrder ON jobs(status);`);
    let accountId;
    let chats = [];
    let stopped = false;
    let closed = false;
    let stopping;
    const pending = new Set();
    const active = new Set();
    const trackActive = (run) => {
        const job = run();
        const settled = job.then(() => { }, () => { });
        active.add(settled);
        void settled.finally(() => active.delete(settled));
        return job;
    };
    const rowOf = (id) => db.prepare('SELECT * FROM jobs WHERE id=? LIMIT 1').get(id);
    function transaction(run) {
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = run();
            db.exec('COMMIT');
            return result;
        }
        catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }
    async function release(sessionId, event, turn) {
        if (stopped || closed || event.type !== 'user/message' || event.data.source.kind !== 'dsh-world-wechat-outgoing')
            return;
        const id = conversationRecordId(deps.worldId, sessionId, event.data.id);
        const row = rowOf(id);
        if (!row || row.status !== 'staged')
            return;
        const source = event.data.source;
        const job = JSON.parse(row.body);
        const identity = speakerIdentity(source.identity);
        const messages = replyMessages(source.messages);
        if (job.accountId !== identity.accountId || job.chatId !== identity.conversationId || JSON.stringify(job.messages) !== JSON.stringify(messages))
            throw new Error('微信发送正文与持久化队列不一致');
        const recorded = await deps.record?.({ sessionId, messageId: event.data.id, seq: event.seq, turn, time: event.time, identity, messages });
        if (recorded && recorded !== id)
            throw new Error('微信发送记录 ID 不一致');
        if (closed)
            return;
        db.prepare("UPDATE jobs SET status='queued' WHERE id=? AND status='staged'").run(id);
    }
    async function ready(session, event) {
        await deps.ctx.sessions.flush(session);
        if (stopped || closed)
            return;
        const turn = session.snapshotEvents().findLast(item => item.type === 'turn/start' && item.seq < event.seq);
        if (turn?.type !== 'turn/start')
            throw new Error('微信发送记录缺少来源轮次');
        await release(session.id, event, turn.data.turn);
    }
    const dispose = deps.ctx.on('session/event', (session, event) => {
        if (stopped || closed || event.type !== 'user/message' || event.data.source.kind !== 'dsh-world-wechat-outgoing')
            return;
        const job = Promise.resolve().then(() => ready(session, event)).catch(error => {
            if (!closed) {
                try {
                    db.prepare("UPDATE jobs SET status='failed',error=? WHERE id=? AND status='staged'").run(String(error), conversationRecordId(deps.worldId, session.id, event.data.id));
                }
                catch { /* database already closed */ }
            }
            deps.ctx.logger.error(error);
        }).finally(() => pending.delete(job));
        pending.add(job);
    });
    async function settle() { while (pending.size)
        await Promise.all(pending); }
    async function recover() {
        await settle();
        let after = '';
        while (!stopped && !closed) {
            const rows = db.prepare("SELECT * FROM jobs WHERE status='staged' AND id>? ORDER BY id LIMIT 50").all(after);
            if (!rows.length)
                return;
            for (const row of rows) {
                if (stopped || closed)
                    return;
                after = row.id;
                const live = deps.ctx.sessions.get(SessionId(row.sessionId));
                if (deps.ctx.agents.get(SessionId(row.sessionId))?.status === 'running')
                    continue;
                if (live)
                    await deps.ctx.sessions.flush(live);
                if (stopped || closed)
                    return;
                const handle = await deps.ctx.sessionPersistence.open(SessionId(row.sessionId), 'read');
                try {
                    let next = 0, found = false, turn = 0;
                    for (;;) {
                        const { events } = await handle.read(next, 128);
                        if (!events.length)
                            break;
                        for (const event of events) {
                            if (event.type === 'turn/start')
                                turn = event.data.turn;
                            if (event.type === 'user/message' && event.data.id === row.messageId && event.data.source.kind === 'dsh-world-wechat-outgoing') {
                                await release(row.sessionId, event, turn);
                                found = true;
                                break;
                            }
                        }
                        if (found)
                            break;
                        next = events.at(-1).seq + 1;
                    }
                    if (!found && !closed)
                        db.prepare("UPDATE jobs SET status='failed',error='发送内容尚未写入会话，未发送' WHERE id=?").run(row.id);
                }
                finally {
                    await handle.close();
                }
            }
        }
    }
    const tools = [defineTool({
            name: 'wechat_chats', description: '分页查看已绑定微信账号允许发送的私聊和群，返回准确 chatId；不能向列表外发送。',
            parameters: { limit: { type: 'integer' }, offset: { type: 'integer' } }, output,
            execute: async ({ limit = 20, offset = 0 }) => {
                if (stopped || !accountId)
                    throw new Error('微信适配器尚未连接');
                if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0)
                    throw new Error('分页参数无效');
                return JSON.stringify({ accountId, chats: chats.slice(offset, offset + limit).map(chat => ({ chatId: chat.id, name: chat.name, type: chat.id.endsWith('@chatroom') ? 'group' : 'private' })), hasMore: offset + limit < chats.length });
            },
        }), wechatSendTool(async (chatId, messages, context) => {
            if (stopped || closed || !accountId)
                throw new Error('微信适配器尚未连接，未安排发送');
            const boundAccount = accountId;
            const chat = chats.find(chat => chat.id === chatId);
            if (!chat)
                throw new Error('只能向 wechat_chats 列出的已配置聊天发送');
            const agent = context.agent;
            if (!agent)
                throw new Error('微信发送需要来源会话');
            context.signal.throwIfAborted();
            const identity = speakerIdentity({ channel: 'wechat', accountId, speakerId: `wechat:${accountId}`, conversationId: chat.id, conversationName: chat.name, conversationType: chat.id.endsWith('@chatroom') ? 'group' : 'private' });
            const message = createUserMessage({ source: { kind: 'dsh-world-wechat-outgoing', form: 'recall', identity, messages }, content: [{ type: 'text', text: `微信待发送给 ${chat.name}（${chat.id}），以下是我已安排的正文，尚未确认发送，不要重复发送：\n${replyText(messages)}` }] });
            const id = conversationRecordId(deps.worldId, agent.id, message.id);
            transaction(() => db.prepare("INSERT INTO jobs(id,sessionId,messageId,status,body) VALUES (?,?,?,'staged',?)").run(id, agent.id, message.id, JSON.stringify({ id, accountId: boundAccount, chatId, messages })));
            context.deferContext(message);
            return JSON.stringify({ id, status: 'queued', total: messages.length, note: '会话记录写入后由适配器发送；尚未确认送达，勿重复调用。' });
        }), defineTool({
            name: 'wechat_delivery', description: '按 wechat_send 返回的 ID 查询排队或发送结果。sent 只代表微信服务器已确认发送，不代表对方已读；uncertain 不得自动重发。',
            parameters: { id: { type: 'string', required: true } }, output,
            execute: async ({ id }) => {
                if (stopped || closed)
                    throw new Error('微信模块已停止');
                if (!/^[a-f0-9]{64}$/.test(id))
                    throw new Error('无效的发送 ID');
                const row = rowOf(id);
                if (!row)
                    throw new Error('没有这条微信发送记录');
                const job = JSON.parse(row.body);
                return JSON.stringify({ id, chatId: job.chatId, status: row.status, confirmed: row.confirmed, total: job.messages.length, ...(row.error ? { error: row.error } : {}) });
            },
        })];
    return {
        tools,
        /** Bound account, chats the adapter reported, and jobs waiting to go out or needing a human check. */
        status() {
            if (stopped || closed)
                return { accountId: accountId ?? null, chats: chats.length, pending: 0, uncertain: 0 };
            const count = (...states) => db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE status IN (${states.map(() => '?').join(',')})`).get(...states).n;
            return { accountId: accountId ?? null, chats: chats.length, pending: count('staged', 'queued', 'claimed'), uncertain: count('uncertain') };
        },
        poll(value) {
            return trackActive(async () => {
                if (stopped || closed)
                    throw new Error('微信模块已停止');
                if (!value || typeof value !== 'object' || Array.isArray(value))
                    throw new Error('无效的适配器绑定');
                const input = value;
                speakerIdentity({ channel: 'wechat', accountId: input.accountId, speakerId: `wechat:${input.accountId}`, conversationId: 'binding' });
                if (!Array.isArray(input.chats) || !input.chats.length || input.chats.length > 1000)
                    throw new Error('无效的目标列表');
                const targets = input.chats.map((value) => {
                    if (!value || typeof value !== 'object' || Array.isArray(value))
                        throw new Error('无效的聊天');
                    const chat = value;
                    speakerIdentity({ channel: 'wechat', accountId: input.accountId, speakerId: `wechat:${input.accountId}`, conversationId: chat.id, conversationName: chat.name });
                    if (typeof chat.name !== 'string' || !chat.name.trim())
                        throw new Error('聊天缺少名称');
                    return { id: chat.id, name: chat.name };
                });
                if (new Set(targets.map(chat => chat.id)).size !== targets.length)
                    throw new Error('聊天 ID 不能重复');
                transaction(() => {
                    const previous = db.prepare('SELECT accountId FROM binding LIMIT 1').get()?.accountId;
                    if (previous && previous !== input.accountId)
                        throw new Error('微信发送队列已绑定其他账号，拒绝切换');
                    db.prepare('INSERT OR IGNORE INTO binding VALUES (?)').run(input.accountId);
                });
                accountId = input.accountId;
                chats = targets;
                await recover();
                if (stopped || closed)
                    throw new Error('微信模块已停止');
                const staleReceipts = [];
                const claimed = transaction(() => {
                    const rows = db.prepare("SELECT * FROM jobs WHERE status IN ('claimed','queued') ORDER BY CASE status WHEN 'claimed' THEN 0 ELSE 1 END,rowid").all();
                    for (const row of rows) {
                        const job = JSON.parse(row.body);
                        if (job.accountId !== accountId)
                            throw new Error('待发送任务的账号已不在配置中，需人工核对');
                        if (!chats.some(chat => chat.id === job.chatId)) {
                            // Unconfigured chat must not head-of-line block active chats: queued jobs were never sent so fail them;
                            // previously claimed jobs may have partially gone out, so mark uncertain for human review.
                            const nextStatus = row.status === 'claimed' ? 'uncertain' : 'failed';
                            const reason = row.status === 'claimed' ? '待发送任务的聊天已不在配置中，需人工核对' : '待发送任务的聊天已不在配置中，未发送';
                            db.prepare('UPDATE jobs SET status=?,error=? WHERE id=?').run(nextStatus, reason, job.id);
                            staleReceipts.push({ id: job.id, confirmed: row.confirmed, status: nextStatus });
                            deps.ctx.logger.warn(`dsh-world WeChat outbox skipped unconfigured chat ${job.chatId} for job ${job.id} (${nextStatus})`);
                            continue;
                        }
                        db.prepare("UPDATE jobs SET status='claimed' WHERE id=?").run(job.id);
                        return job;
                    }
                    return undefined;
                });
                for (const stale of staleReceipts) {
                    try {
                        await deps.receipt?.(stale);
                    }
                    catch (error) {
                        deps.ctx.logger.warn('dsh-world WeChat stale receipt failed:', error);
                    }
                }
                return claimed;
            });
        },
        receipt(receipt) {
            return trackActive(async () => {
                if (stopped || closed)
                    throw new Error('微信模块已停止');
                const row = rowOf(receipt.id);
                if (!row && !deps.receipt)
                    throw new Error('回执存储不可用');
                if (row) {
                    const job = JSON.parse(row.body);
                    if (!['claimed', 'sent', 'uncertain', 'failed'].includes(row.status) || receipt.confirmed < row.confirmed || receipt.confirmed > job.messages.length || (receipt.status === 'sent') !== (receipt.confirmed === job.messages.length) || (receipt.status === 'failed' && receipt.confirmed !== 0) || (row.status === 'sent' && receipt.status !== 'sent'))
                        throw new Error('无效或过时的微信回执');
                }
                await deps.receipt?.(receipt);
                if (row && !closed)
                    transaction(() => db.prepare('UPDATE jobs SET status=?,confirmed=? WHERE id=?').run(receipt.status, receipt.confirmed, receipt.id));
            });
        },
        stop() {
            if (stopping)
                return stopping;
            stopped = true;
            dispose();
            return stopping = (async () => {
                while (pending.size || active.size)
                    await Promise.all([...pending, ...active]);
                if (!closed) {
                    closed = true;
                    db.close();
                }
            })();
        },
    };
}
