import { reportClientError } from './lib/api';

App({
  onError(msg: string) {
    reportClientError('runtime_error', {
      code: 'app_error',
      message: msg.slice(0, 200),
      route: '/mp',
    });
  },
  onUnhandledRejection(res: { reason: unknown }) {
    const message = res?.reason instanceof Error ? res.reason.message : String(res?.reason ?? 'unhandled_rejection');
    reportClientError('unhandled_rejection', {
      code: 'promise',
      message: message.slice(0, 200),
      route: '/mp',
    });
  },
});
