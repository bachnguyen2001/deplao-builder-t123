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
const BOT = { id: 7012345678, username: 'porter_a_bot', first_name: 'Porter A' };

const route = () => accountRoutes().find(r => r.operationId === 'telegramConnectBot')!;

function makeCtx(answers: Record<string, any>, token = TOKEN) {
    const ipc = jest.fn(async (channel: string, ..._args: any[]) => answers[channel]);
    return { ipc, body: { bot_token: token }, params: {}, call: jest.fn() } as any;
}

beforeEach(() => invalidateAccounts.mockClear());

test('valid token saves, starts and returns bot info', async () => {
    const ctx = makeCtx({
        'telegram:validateBot': { success: true, bot: BOT },
        'db:saveAccount': { success: true },
        'telegram:startBot': { success: true, state: 'polling' },
    });
    const res = await route().handler(ctx);
    expect(res).toEqual({ account_id: '7012345678', username: 'porter_a_bot', first_name: 'Porter A', state: 'polling' });
    expect(ctx.ipc).toHaveBeenCalledWith('db:saveAccount', expect.objectContaining({
        zalo_id: '7012345678', channel: 'telegram_bot', cookies: TOKEN, username: 'porter_a_bot',
    }));
    expect(ctx.ipc).toHaveBeenCalledWith('telegram:startBot', expect.objectContaining({ accountId: '7012345678', botToken: TOKEN }));
    expect(invalidateAccounts).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(res)).not.toContain(TOKEN);
});

test('invalid token is 400 and saves nothing', async () => {
    const ctx = makeCtx({ 'telegram:validateBot': { success: false, error: 'Unauthorized' } });
    await expect(route().handler(ctx)).rejects.toMatchObject({ status: 400, code: 'TELEGRAM_BOT_INVALID', message: 'Unauthorized' });
    expect(ctx.ipc).toHaveBeenCalledTimes(1);
});

test('conflict keeps the account and returns state conflict', async () => {
    const ctx = makeCtx({
        'telegram:validateBot': { success: true, bot: BOT },
        'db:saveAccount': { success: true },
        'telegram:startBot': { success: false, state: 'conflict', error: 'other poller' },
    });
    const res = await route().handler(ctx);
    expect(res.state).toBe('conflict');
    expect(ctx.ipc.mock.calls.map((c: any[]) => c[0])).not.toContain('login:removeAccount');
});

test('other start failure removes the account and is 502', async () => {
    const ctx = makeCtx({
        'telegram:validateBot': { success: true, bot: BOT },
        'db:saveAccount': { success: true },
        'telegram:startBot': { success: false, error: 'boom' },
        'login:removeAccount': { success: true },
    });
    await expect(route().handler(ctx)).rejects.toMatchObject({ status: 502, code: 'TELEGRAM_BOT_START_FAILED', message: 'boom' });
    expect(ctx.ipc).toHaveBeenCalledWith('login:removeAccount', { zaloId: '7012345678', deleteData: true });
});

test('token is trimmed', async () => {
    const ctx = makeCtx({
        'telegram:validateBot': { success: true, bot: BOT },
        'db:saveAccount': { success: true },
        'telegram:startBot': { success: true, state: 'polling' },
    }, `  ${TOKEN}  `);
    await route().handler(ctx);
    expect(ctx.ipc).toHaveBeenCalledWith('telegram:validateBot', TOKEN);
    expect(ctx.ipc).toHaveBeenCalledWith('db:saveAccount', expect.objectContaining({ cookies: TOKEN }));
    expect(ctx.ipc).toHaveBeenCalledWith('telegram:startBot', expect.objectContaining({ botToken: TOKEN }));
});
