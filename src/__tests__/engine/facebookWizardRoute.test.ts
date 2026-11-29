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

const route = (id: string) => accountRoutes().find(r => r.operationId === id)!;
const USER_STEP = { type: 'user_input', step_id: 'fi.mau.meta.login', instructions: 'Đăng nhập', user_input: { fields: [] } };

function makeCtx(answers: Record<string, any>, params: Record<string, string> = {}, body: any = {}) {
    const ipc = jest.fn(async (channel: string, ..._args: any[]) => answers[channel]);
    const ipcLong = jest.fn(async (channel: string, _timeoutMs: number, ..._args: any[]) => answers[channel]);
    return { ipc, ipcLong, params, body, call: jest.fn() } as any;
}

beforeEach(() => invalidateAccounts.mockClear());

test('start returns the first step', async () => {
    const ctx = makeCtx({ 'fb:startMessengerLiteLogin': { success: true, sessionId: 's1', step: USER_STEP } });
    const res = await route('facebookWizardStart').handler(ctx);
    expect(res).toEqual({ state: 'step', session_id: 's1', step: USER_STEP, waiting: false });
    expect(ctx.ipcLong).toHaveBeenCalledWith('fb:startMessengerLiteLogin', 125_000, {});
});

test('submit that completes returns the account id, never the account row', async () => {
    const ctx = makeCtx(
        { 'fb:submitMessengerLiteLogin': { success: true, account: { session_data: 'SECRET' }, facebookId: '6159', name: 'Toa A' } },
        { sessionId: 's1' }, { input: { password: 'pw' } });
    const res = await route('facebookWizardSubmit').handler(ctx);
    expect(res).toEqual({ state: 'done', account_id: '6159', name: 'Toa A' });
    expect(JSON.stringify(res)).not.toContain('SECRET');
    expect(invalidateAccounts).toHaveBeenCalledTimes(1);
    expect(ctx.ipcLong).toHaveBeenCalledWith('fb:submitMessengerLiteLogin', 125_000, { sessionId: 's1', input: { password: 'pw' } });
});

test('a rejected step keeps the session', async () => {
    const ctx = makeCtx({ 'fb:submitMessengerLiteLogin': { success: false, error: 'Sai mã' } }, { sessionId: 's1' }, { input: {} });
    expect(await route('facebookWizardSubmit').handler(ctx)).toEqual({ state: 'error', session_id: 's1', error: 'Sai mã' });
});

test('an expired session is reported as expired', async () => {
    const ctx = makeCtx({ 'fb:submitMessengerLiteLogin': { success: false, expired: true, error: 'hết hạn' } }, { sessionId: 's1' }, { input: {} });
    expect(await route('facebookWizardSubmit').handler(ctx)).toEqual({ state: 'expired', error: 'hết hạn' });
});

test('wait while approval is pending', async () => {
    const step = { type: 'display_and_wait', step_id: 'x', instructions: 'Mở Facebook', display_and_wait: { can_cancel: true } };
    const ctx = makeCtx({ 'fb:waitMessengerLiteLogin': { success: true, sessionId: 's1', step, waiting: true } }, { sessionId: 's1' });
    expect(await route('facebookWizardWait').handler(ctx)).toEqual({ state: 'step', session_id: 's1', step, waiting: true });
});

test('a reCAPTCHA step cancels the session and is final', async () => {
    const ctx = makeCtx({ 'fb:submitMessengerLiteLogin': { success: true, sessionId: 's1', step: { type: 'cookies', step_id: 'c' } } },
        { sessionId: 's1' }, { input: {} });
    const res = await route('facebookWizardSubmit').handler(ctx);
    expect(res).toMatchObject({ state: 'error_final', code: 'FB_RECAPTCHA_REQUIRED' });
    expect(ctx.ipc).toHaveBeenCalledWith('fb:cancelMessengerLiteLogin', { sessionId: 's1' });
});

test('start failure is final', async () => {
    const ctx = makeCtx({ 'fb:startMessengerLiteLogin': { success: false, error: 'no bridge' } });
    expect(await route('facebookWizardStart').handler(ctx))
        .toEqual({ state: 'error_final', code: 'FB_LOGIN_START_FAILED', error: 'no bridge' });
});

test('back and cancel call their IPC', async () => {
    const ctx = makeCtx({ 'fb:backMessengerLiteLogin': { success: true, sessionId: 's1', step: USER_STEP } }, { sessionId: 's1' });
    expect(await route('facebookWizardBack').handler(ctx)).toMatchObject({ state: 'step', session_id: 's1' });
    expect(await route('facebookWizardCancel').handler(ctx)).toEqual({ state: 'expired', error: '' });
    expect(ctx.ipc).toHaveBeenCalledWith('fb:cancelMessengerLiteLogin', { sessionId: 's1' });
});
