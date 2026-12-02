/**
 * Accounts group: list, status, connect/disconnect, proxy.
 * IPC channels: login:getAccounts, login:checkHealth, login:connect, login:disconnect,
 * fb:connect, fb:disconnect, fb:checkHealth, telegramUser:startListener, telegramUser:isConnected,
 * proxy:getForAccount, proxy:setAccount, proxy:list.
 */
import { randomUUID } from 'node:crypto';
import EventBroadcaster from '../../event/EventBroadcaster';
import { s } from '../schema';
import { ApiError, route, RouteDef } from '../types';
import { accountAllowed } from '../auth/ApiAuth';
import { CHANNELS } from '../channels/ChannelActions';
import { accountParams, scrub } from './common';
import { tr } from '../../../shared/i18n';

const accountSchema = s.object({
    id: s.string(), channel: s.string(), display_name: s.string(), avatar_url: s.string(), phone: s.string(),
    online: s.boolean(), is_business: s.boolean(), listener_active: s.boolean(),
    created_at: s.any().nullable(), last_seen: s.any().nullable(),
});

function maskProxy(p: any): any {
    if (!p || typeof p !== 'object') return p;
    const { password, ...rest } = p;
    return { ...scrub(rest), has_password: !!password };
}

async function rawAccount(ctx: any, accountId: string): Promise<any> {
    const res = await ctx.call('login:getAccounts');
    return (res?.accounts || []).find((a: any) => String(a.zalo_id) === String(accountId)) || null;
}

interface QrSessionState {
    status: string;
    qrDataUrl: string;
    message?: string;
    accountId?: string;
    accountName?: string;
    updatedAt: number;
}

const qrSessions = new Map<string, QrSessionState>();
const QR_SESSION_TTL_MS = 15 * 60_000;

/** Apply one `qr:update` payload to the session store. Pure (no I/O), returns the new status or null if ignored. */
export function applyQrUpdate(sessions: Map<string, QrSessionState>, data: any, now: number): string | null {
    const tempId = String(data?.tempId || '');
    if (!tempId) return null;
    const prev = sessions.get(tempId);
    const status = String(data?.status || prev?.status || 'waiting');
    sessions.set(tempId, {
        status,
        qrDataUrl: data?.qrDataUrl ? String(data.qrDataUrl) : (prev?.qrDataUrl || ''),
        message: data?.message ? String(data.message) : undefined,
        accountId: data?.zaloId ? String(data.zaloId) : prev?.accountId,
        accountName: data?.displayName ? String(data.displayName) : prev?.accountName,
        updatedAt: now,
    });
    const cutoff = now - QR_SESSION_TTL_MS;
    for (const [k, v] of sessions) {
        if (v.updatedAt < cutoff) sessions.delete(k);
    }
    return status;
}

function refreshAccounts(): void {
    try {
        // Lazy require: ApiPlatform imports the routes, so a top-level import would be circular.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        require('../ApiPlatform').default.getInstance().invalidateAccounts();
    } catch { /* the account list refreshes on its own after 3 s */ }
}

type WizardIpc = {
    success?: boolean; sessionId?: string; step?: any; waiting?: boolean; expired?: boolean;
    cancelled?: boolean; error?: string; facebookId?: string; name?: string;
};

/** Bridge login steps wait up to 120 s (FacebookE2EEBridge); the default IPC timeout is 30 s. */
const WIZARD_IPC_TIMEOUT_MS = 125_000;

function wizardIpc(ctx: any, channel: string, payload: Record<string, unknown>): Promise<WizardIpc> {
    return ctx.ipcLong ? ctx.ipcLong(channel, WIZARD_IPC_TIMEOUT_MS, payload) : ctx.ipc(channel, payload);
}

/**
 * Facebook login wizard IPC result → REST answer. Never returns the account row, cookies or session data.
 * state: step (next step) | done (account created) | error (step rejected, session alive) | expired | error_final.
 */
export async function wizardAnswer(ctx: any, res: WizardIpc, sessionId: string): Promise<Record<string, unknown>> {
    if (res?.success && res.facebookId) {
        refreshAccounts();
        return { state: 'done', account_id: String(res.facebookId), name: String(res.name || '') };
    }
    if (res?.success && res.step) {
        const sid = String(res.sessionId || sessionId);
        if (res.step.type === 'cookies') {
            // reCAPTCHA runs in a browser window on the engine machine: nobody sees it in headless mode.
            await Promise.resolve(ctx.ipc('fb:cancelMessengerLiteLogin', { sessionId: sid })).catch(() => {});
            return {
                state: 'error_final', code: 'FB_RECAPTCHA_REQUIRED',
                error: tr('Facebook yêu cầu xác minh reCAPTCHA. Hãy đăng nhập Facebook trên điện thoại hoặc trình duyệt bằng tài khoản này trước, rồi thử lại.'),
            };
        }
        return { state: 'step', session_id: sid, step: res.step, waiting: !!res.waiting };
    }
    if (res?.expired || res?.cancelled) {
        return { state: 'expired', error: String(res.error || tr('Phiên đăng nhập đã hết hạn. Vui lòng bắt đầu lại.')) };
    }
    if (!sessionId) {
        return { state: 'error_final', code: 'FB_LOGIN_START_FAILED', error: String(res?.error || tr('Không thể khởi tạo đăng nhập Facebook.')) };
    }
    return { state: 'error', session_id: sessionId, error: String(res?.error || tr('Xác thực Facebook thất bại.')) };
}

const wizardParams = s.object({ sessionId: s.string().min(1).max(100) });

/** Named so EventBroadcaster.onBeforeSend dedupes it (same reference) and rehooking is idempotent. */
function onQrUpdate(data: any): void {
    if (applyQrUpdate(qrSessions, data, Date.now()) !== 'success') return;
    refreshAccounts();
}

/**
 * (Re)register the QR hook. Call at startup and after a workspace switch: clearBeforeSendHooks() removes every hook,
 * and without this all QR sessions stay at 'initializing'. Safe to call any number of times.
 */
export function rehookQrSessions(): void {
    EventBroadcaster.onBeforeSend('qr:update', onQrUpdate);
}

export function accountRoutes(): RouteDef[] {
    rehookQrSessions();
    return [
        route({
            method: 'GET', path: '/accounts', scope: 'accounts:read', tags: ['Tài khoản'], operationId: 'listAccounts',
            summary: tr('Danh sách tài khoản (Zalo, Facebook, Telegram) mà key được phép'),
            query: s.object({
                channel: s.enum(['zalo', 'facebook', 'telegram_user', 'telegram_bot'] as const).optional().describe(tr('Lọc theo kênh')),
                online: s.boolean().optional().describe(tr('Chỉ tài khoản đang online')),
            }),
            response: s.array(accountSchema),
            handler: async ctx => {
                const list = await ctx.listAccounts();
                return list
                    .filter((a: any) => accountAllowed(ctx.principal, a.id))
                    .filter((a: any) => !ctx.query.channel || a.channel === ctx.query.channel)
                    .filter((a: any) => ctx.query.online === undefined || a.online === ctx.query.online);
            },
        }),
        route({
            method: 'GET', path: '/accounts/:accountId', scope: 'accounts:read', tags: ['Tài khoản'], operationId: 'getAccount',
            summary: tr('Thông tin một tài khoản'),
            params: accountParams,
            response: accountSchema,
            handler: ctx => ctx.account(ctx.params.accountId),
        }),
        route({
            method: 'GET', path: '/accounts/:accountId/status', scope: 'accounts:read', tags: ['Tài khoản'], operationId: 'getAccountStatus',
            summary: tr('Trạng thái kết nối/listener chi tiết và proxy đang dùng'),
            params: accountParams,
            handler: async ctx => {
                const acc = await ctx.account(ctx.params.accountId);
                let health: any = null;
                try {
                    if (acc.channel === CHANNELS.ZALO) {
                        const res = await ctx.call('login:checkHealth', { zaloIds: [acc.id] });
                        health = res?.results?.[0] || null;
                    } else if (acc.channel === CHANNELS.FACEBOOK) {
                        health = await ctx.call('fb:checkHealth', { accountId: acc.id });
                    } else if (acc.channel === CHANNELS.TELEGRAM_USER) {
                        health = await ctx.ipc('telegramUser:isConnected', acc.id);
                    } else if (acc.channel === CHANNELS.TELEGRAM_BOT) {
                        const d = await ctx.ipc('telegram:botStatus', acc.id);
                        health = d?.success ? {
                            poll_state: d.state, webhook_url_set: d.webhookUrlSet,
                            pending_update_count: d.pendingUpdates, webhook_last_error: d.webhookLastError,
                        } : { error: d?.error || 'telegram:botStatus failed' };
                    }
                } catch (err: any) {
                    health = { error: err?.message || String(err) };
                }
                let proxy: any = null;
                try {
                    const p = await ctx.call('proxy:getForAccount', { zaloId: acc.id });
                    proxy = maskProxy(p?.proxy ?? null);
                } catch { proxy = null; }
                return { account: acc, health: scrub(health), proxy };
            },
        }),
        route({
            method: 'POST', path: '/accounts/:accountId/connect', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'connectAccount',
            summary: tr('Kết nối lại tài khoản bằng phiên đã lưu'),
            description: tr('Dùng phiên đăng nhập đã lưu trên máy (không nhận cookie từ client). Zalo: login:connect; Facebook: fb:connect; Telegram: telegramUser:startListener. Telegram bot: chạy lại vòng nhận tin bằng token đã lưu (sau lỗi 409 khi nơi khác đã tắt).'),
            params: accountParams,
            handler: async ctx => {
                const acc = await ctx.account(ctx.params.accountId);
                if (acc.channel === CHANNELS.FACEBOOK) {
                    const r = await ctx.call('fb:connect', { accountId: acc.id }, { timeoutMs: 120_000 });
                    return { connected: true, listener_connected: !!r?.listenerConnected };
                }
                const raw = await rawAccount(ctx, acc.id);
                if (!raw) throw new ApiError(404, 'NOT_FOUND', tr('Không tìm thấy phiên đăng nhập đã lưu'));
                if (acc.channel === CHANNELS.TELEGRAM_BOT) {
                    const token = String(raw.cookies || '').trim();
                    if (!token) throw new ApiError(409, 'CONFLICT', tr('Không còn token của bot, thêm lại bot bằng token'));
                    const start = await ctx.ipc('telegram:startBot', {
                        accountId: acc.id, botToken: token,
                        botUsername: String(raw.username || ''), botFirstName: String(raw.full_name || acc.display_name || ''),
                    });
                    const state = start?.success === true ? 'polling' : start?.state === 'conflict' ? 'conflict' : null;
                    if (!state) throw new ApiError(502, 'TELEGRAM_BOT_START_FAILED', start?.error || tr('Không thể khởi động Bot'));
                    refreshAccounts();
                    return { connected: state === 'polling', state };
                }
                if (acc.channel === CHANNELS.TELEGRAM_USER) {
                    if (!raw.cookies) throw new ApiError(409, 'CONFLICT', tr('Phiên Telegram không còn, cần đăng nhập lại trên app'));
                    await ctx.call('telegramUser:startListener', { accountId: acc.id, phoneNumber: '', stringSession: raw.cookies }, { timeoutMs: 120_000 });
                    return { connected: true };
                }
                if (acc.channel === CHANNELS.ZALO) {
                    await ctx.call('login:connect', {
                        auth: { cookies: raw.cookies || '', imei: raw.imei || '', userAgent: raw.user_agent || '' },
                    }, { timeoutMs: 120_000 });
                    return { connected: true };
                }
                throw new ApiError(422, 'CHANNEL_UNSUPPORTED', tr('Kênh {{channel}} chưa hỗ trợ kết nối qua API', { channel: acc.channel }));
            },
        }),
        route({
            method: 'POST', path: '/accounts/:accountId/disconnect', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'disconnectAccount',
            summary: tr('Ngắt kết nối tài khoản (giữ dữ liệu)'),
            params: accountParams,
            handler: async ctx => {
                const acc = await ctx.account(ctx.params.accountId);
                if (acc.channel === CHANNELS.FACEBOOK) await ctx.call('fb:disconnect', { accountId: acc.id });
                else await ctx.call('login:disconnect', { zaloId: acc.id });
                return { disconnected: true };
            },
        }),
        route({
            method: 'GET', path: '/accounts/:accountId/proxy', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'getAccountProxy',
            summary: tr('Proxy đang gán cho tài khoản (không trả mật khẩu)'),
            params: accountParams,
            handler: async ctx => {
                await ctx.account(ctx.params.accountId);
                const res = await ctx.call('proxy:getForAccount', { zaloId: ctx.params.accountId });
                return maskProxy(res?.proxy ?? null);
            },
        }),
        route({
            method: 'PUT', path: '/accounts/:accountId/proxy', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'setAccountProxy',
            summary: tr('Gán proxy (id trong danh sách proxy) hoặc bỏ proxy (null)'),
            params: accountParams,
            body: s.object({ proxy_id: s.int().nullable().describe(tr('ID proxy từ GET /proxies; null = bỏ proxy')) }),
            handler: async ctx => {
                await ctx.account(ctx.params.accountId);
                await ctx.call('proxy:setAccount', { zaloId: ctx.params.accountId, proxyId: ctx.body.proxy_id ?? null });
                return { proxy_id: ctx.body.proxy_id ?? null };
            },
        }),
        route({
            method: 'GET', path: '/proxies', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'listProxies',
            summary: tr('Danh sách proxy đã cấu hình (không trả mật khẩu)'),
            handler: async ctx => {
                const res = await ctx.call('proxy:list');
                const list = Array.isArray(res) ? res : (res?.proxies || res?.items || []);
                return list.map(maskProxy);
            },
        }),
        route({
            method: 'POST', path: '/accounts/zalo/qr', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'startZaloQrLogin',
            summary: tr('Bắt đầu phiên đăng nhập Zalo bằng mã QR'),
            body: s.object({ proxy_id: s.int().nullable().optional() }).optional(),
            handler: async ctx => {
                rehookQrSessions();
                const tempId = randomUUID();
                qrSessions.set(tempId, { status: 'initializing', qrDataUrl: '', updatedAt: Date.now() });
                const res = await ctx.call('login:qr', { tempId, proxyId: ctx.body?.proxy_id ?? null });
                if (res && res.success === false) {
                    throw new ApiError(500, 'QR_START_FAILED', res.error || tr('Không thể khởi tạo mã QR'));
                }
                return { temp_id: tempId };
            },
        }),
        route({
            method: 'GET', path: '/accounts/zalo/qr/:tempId', scope: 'accounts:read', tags: ['Tài khoản'], operationId: 'getZaloQrStatus',
            summary: tr('Lấy mã QR và trạng thái phiên đăng nhập Zalo'),
            params: s.object({ tempId: s.string() }),
            handler: async ctx => {
                const state = qrSessions.get(ctx.params.tempId);
                if (!state) throw new ApiError(404, 'NOT_FOUND', tr('Không tìm thấy phiên QR'));
                return {
                    temp_id: ctx.params.tempId,
                    status: state.status,
                    qr_data_url: state.qrDataUrl,
                    message: state.message ?? null,
                    account_id: state.accountId ?? null,
                    account_name: state.accountName ?? null,
                };
            },
        }),
        route({
            method: 'POST', path: '/accounts/zalo/qr/:tempId/abort', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'abortZaloQrLogin',
            summary: tr('Hủy phiên đăng nhập Zalo bằng mã QR'),
            params: s.object({ tempId: s.string() }),
            handler: async ctx => {
                await ctx.call('login:qr:abort', { tempId: ctx.params.tempId }).catch(() => {});
                qrSessions.delete(ctx.params.tempId);
                return { aborted: true };
            },
        }),
        route({
            method: 'DELETE', path: '/accounts/:accountId', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'removeAccount',
            summary: tr('Xóa tài khoản và phiên đăng nhập khỏi engine'),
            params: accountParams,
            handler: async ctx => {
                const acc = await ctx.account(ctx.params.accountId);
                if (acc.channel === CHANNELS.FACEBOOK) {
                    await ctx.call('fb:removeAccount', { accountId: acc.id });
                } else {
                    await ctx.call('login:removeAccount', { zaloId: acc.id, deleteData: true });
                }
                return { removed: true, account_id: acc.id };
            },
        }),
        route({
            method: 'POST', path: '/accounts/facebook/login', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'loginFacebookCredentials',
            summary: tr('Đăng nhập Facebook Messenger bằng tài khoản/mật khẩu (hỗ trợ 2FA)'),
            body: s.object({
                username: s.string().min(1),
                password: s.string().min(1),
                two_fa_secret: s.string().optional(),
            }),
            handler: async ctx => {
                const res = await ctx.call('fb:loginWithCredentials', {
                    username: ctx.body.username,
                    password: ctx.body.password,
                    twoFASecret: ctx.body.two_fa_secret,
                }, { timeoutMs: 120_000 });
                if (!res?.success) {
                    throw new ApiError(400, 'FB_LOGIN_FAILED', res?.error || res?.result?.error || tr('Đăng nhập Facebook thất bại'));
                }
                return { success: true, account: scrub(res.result || res) };
            },
        }),
        route({
            method: 'POST', path: '/accounts/telegram/send-code', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'telegramSendCode',
            summary: tr('Gửi mã OTP đăng nhập Telegram User'),
            body: s.object({ phone_number: s.string().min(4) }),
            handler: async ctx => {
                const res = await ctx.ipc('telegramUser:sendCode', ctx.body.phone_number, { timeoutMs: 60_000 });
                if (res && res.success === false) {
                    throw new ApiError(400, 'TELEGRAM_SEND_CODE_FAILED', res.error || tr('Không gửi được mã OTP Telegram'));
                }
                return scrub(res);
            },
        }),
        route({
            method: 'POST', path: '/accounts/telegram/sign-in', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'telegramSignIn',
            summary: tr('Xác nhận mã OTP đăng nhập Telegram User'),
            body: s.object({
                phone_number: s.string().min(4),
                code: s.string().min(1),
                phone_code_hash: s.string().min(1),
            }),
            handler: async ctx => {
                const res = await ctx.call('telegramUser:signIn', {
                    phoneNumber: ctx.body.phone_number,
                    code: ctx.body.code,
                    phoneCodeHash: ctx.body.phone_code_hash,
                }, { timeoutMs: 60_000 });
                if (res && res.success === false && !res.needs2FA) {
                    throw new ApiError(400, 'TELEGRAM_SIGN_IN_FAILED', res.error || tr('Đăng nhập Telegram thất bại'));
                }
                return scrub(res);
            },
        }),
        route({
            method: 'POST', path: '/accounts/telegram/sign-in-2fa', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'telegramSignIn2FA',
            summary: tr('Xác nhận mật khẩu 2FA khi đăng nhập Telegram User'),
            body: s.object({ password: s.string().min(1) }),
            handler: async ctx => {
                const res = await ctx.ipc('telegramUser:signIn2FA', ctx.body.password, { timeoutMs: 60_000 });
                if (res && res.success === false) {
                    throw new ApiError(400, 'TELEGRAM_2FA_FAILED', res.error || tr('Mật khẩu 2FA Telegram không đúng'));
                }
                return scrub(res);
            },
        }),
        route({
            method: 'POST', path: '/accounts/telegram/bot', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'telegramConnectBot',
            summary: tr('Kết nối Telegram Bot bằng Bot Token'),
            description: tr('Kiểm token, lưu bot vào engine và bắt đầu nhận tin. state=conflict: token đang nhận tin ở nơi khác, engine tự thử lại.'),
            body: s.object({ bot_token: s.string().min(10) }),
            handler: async ctx => {
                const token = String(ctx.body.bot_token).trim();
                const check = await ctx.ipc('telegram:validateBot', token);
                if (!check?.success || !check?.bot?.id) {
                    throw new ApiError(400, 'TELEGRAM_BOT_INVALID', check?.error || tr('Bot Token không hợp lệ'));
                }
                const accountId = String(check.bot.id);
                const username = String(check.bot.username || '');
                const firstName = String(check.bot.first_name || '');
                const saved = await ctx.ipc('db:saveAccount', {
                    zalo_id: accountId, full_name: firstName || 'Telegram Bot', avatar_url: '', phone: '', username,
                    imei: '', cookies: token, user_agent: '', is_active: 1, created_at: new Date().toISOString(), channel: 'telegram_bot',
                });
                if (saved?.success === false) {
                    throw new ApiError(502, 'TELEGRAM_BOT_START_FAILED', tr('Không lưu được bot'));
                }
                const start = await ctx.ipc('telegram:startBot', { accountId, botToken: token, botUsername: username, botFirstName: firstName });
                let state: 'polling' | 'conflict';
                if (start?.success === true) {
                    state = 'polling';
                } else if (start?.state === 'conflict') {
                    state = 'conflict';
                } else {
                    await ctx.ipc('login:removeAccount', { zaloId: accountId, deleteData: true }).catch(() => {});
                    throw new ApiError(502, 'TELEGRAM_BOT_START_FAILED', start?.error || tr('Không thể khởi động Bot'));
                }
                refreshAccounts();
                return { account_id: accountId, username, first_name: firstName, state };
            },
        }),
        route({
            method: 'POST', path: '/accounts/facebook/wizard', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'facebookWizardStart',
            summary: tr('Bắt đầu đăng nhập Facebook (từng bước)'),
            description: tr('Mở phiên đăng nhập Messenger Lite. Trả bước đầu tiên (nhập email / mật khẩu). Phiên hết hạn sau 10 phút không dùng.'),
            handler: async ctx => wizardAnswer(ctx, await wizardIpc(ctx, 'fb:startMessengerLiteLogin', {}), ''),
        }),
        route({
            method: 'POST', path: '/accounts/facebook/wizard/:sessionId/submit', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'facebookWizardSubmit',
            summary: tr('Gửi giá trị cho bước đăng nhập Facebook hiện tại'),
            description: tr('input: {mã ô: giá trị} theo step.user_input.fields. Giá trị không được ghi log.'),
            params: wizardParams,
            body: s.object({ input: s.record(s.string().max(16 * 1024), 8) }),
            handler: async ctx => {
                const sessionId = String(ctx.params.sessionId);
                return wizardAnswer(ctx, await wizardIpc(ctx, 'fb:submitMessengerLiteLogin', { sessionId, input: ctx.body.input }), sessionId);
            },
        }),
        route({
            method: 'POST', path: '/accounts/facebook/wizard/:sessionId/wait', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'facebookWizardWait',
            summary: tr('Chờ xác nhận đăng nhập Facebook trên thiết bị khác'),
            params: wizardParams,
            handler: async ctx => {
                const sessionId = String(ctx.params.sessionId);
                return wizardAnswer(ctx, await wizardIpc(ctx, 'fb:waitMessengerLiteLogin', { sessionId }), sessionId);
            },
        }),
        route({
            method: 'POST', path: '/accounts/facebook/wizard/:sessionId/back', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'facebookWizardBack',
            summary: tr('Chọn cách xác minh khác cho đăng nhập Facebook'),
            params: wizardParams,
            handler: async ctx => {
                const sessionId = String(ctx.params.sessionId);
                return wizardAnswer(ctx, await wizardIpc(ctx, 'fb:backMessengerLiteLogin', { sessionId }), sessionId);
            },
        }),
        route({
            method: 'POST', path: '/accounts/facebook/wizard/:sessionId/cancel', scope: 'accounts:manage', tags: ['Tài khoản'], operationId: 'facebookWizardCancel',
            summary: tr('Huỷ phiên đăng nhập Facebook'),
            params: wizardParams,
            handler: async ctx => {
                await ctx.ipc('fb:cancelMessengerLiteLogin', { sessionId: String(ctx.params.sessionId) });
                return { state: 'expired', error: '' };
            },
        }),
    ];
}
