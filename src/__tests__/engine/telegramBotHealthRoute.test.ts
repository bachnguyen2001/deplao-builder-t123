jest.mock('../../services/event/EventBroadcaster', () => ({
    __esModule: true,
    default: { onBeforeSend: () => () => {} },
}));
const invalidateAccounts = jest.fn();
jest.mock('../../services/api/ApiPlatform', () => ({
    __esModule: true,
    default: { getInstance: () => ({ invalidateAccounts }) },
}));
import { accountRoutes } from '../../services/api/routes/accounts';

const TOKEN = '7012345678:AAH_fake-token-for-tests_0123456789abcd';
const ID = '7012345678';

const find = (operationId: string) => accountRoutes().find(r => r.operationId === operationId)!;

function makeCtx(ipcAnswers: Record<string, any>, cookies = TOKEN) {
    const callAnswers: Record<string, any> = {
        'login:getAccounts': {
            accounts: [{ zalo_id: ID, channel: 'telegram_bot', cookies, full_name: 'Porter A', username: 'porter_a_bot' }],
        },
    };
    return {
        ipc: jest.fn(async (ch: string, ..._a: any[]) => ipcAnswers[ch]),
        call: jest.fn(async (ch: string) => callAnswers[ch]),
        account: jest.fn(async () => ({ id: ID, channel: 'telegram_bot', display_name: 'Porter A' })),
        params: { accountId: ID },
    } as any;
}

beforeEach(() => invalidateAccounts.mockClear());

test('status of a polling bot', async () => {
    const ctx = makeCtx({ 'telegram:botStatus': { success: true, state: 'polling', webhookUrlSet: false, pendingUpdates: 0, webhookLastError: null } });
    const res = await find('getAccountStatus').handler(ctx);
    expect(res.health).toEqual({ poll_state: 'polling', webhook_url_set: false, pending_update_count: 0, webhook_last_error: null });
});

test('status of a bot paused by a webhook', async () => {
    const ctx = makeCtx({ 'telegram:botStatus': { success: true, state: 'conflict', webhookUrlSet: true, pendingUpdates: 5, webhookLastError: null } });
    const res = await find('getAccountStatus').handler(ctx);
    expect(res.health.poll_state).toBe('conflict');
    expect(res.health.webhook_url_set).toBe(true);
});

test('status ipc failure keeps 200', async () => {
    const ctx = makeCtx({ 'telegram:botStatus': { success: false, error: 'x' } });
    const res = await find('getAccountStatus').handler(ctx);
    expect(res.health).toEqual({ error: 'x' });
});

test('connect resumes the bot with the stored token', async () => {
    const ctx = makeCtx({ 'telegram:startBot': { success: true, state: 'polling' } });
    const res = await find('connectAccount').handler(ctx);
    expect(res).toEqual({ connected: true, state: 'polling' });
    expect(ctx.ipc).toHaveBeenCalledWith('telegram:startBot', expect.objectContaining({ accountId: ID, botToken: TOKEN }));
    expect(JSON.stringify(res)).not.toContain(TOKEN);
});

test('connect still in conflict', async () => {
    const ctx = makeCtx({ 'telegram:startBot': { success: false, state: 'conflict', error: 'other poller' } });
    const res = await find('connectAccount').handler(ctx);
    expect(res).toEqual({ connected: false, state: 'conflict' });
});

test('connect other failure is 502', async () => {
    const ctx = makeCtx({ 'telegram:startBot': { success: false, error: 'boom' } });
    await expect(find('connectAccount').handler(ctx)).rejects.toMatchObject({ status: 502, code: 'TELEGRAM_BOT_START_FAILED' });
});

test('connect without token is 409', async () => {
    const ctx = makeCtx({}, '');
    await expect(find('connectAccount').handler(ctx)).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(ctx.ipc).not.toHaveBeenCalledWith('telegram:startBot', expect.anything());
});
