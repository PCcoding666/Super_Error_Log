type PrivacyResolve = (res: { buttonId?: string; event: 'agree' | 'disagree' }) => void;

type PrivacyPopupInstance = {
  setData(data: { visible?: boolean; contractName?: string }): void;
  _resolvePrivacy?: PrivacyResolve;
};

const mountedPopups: PrivacyPopupInstance[] = [];
let globalHookRegistered = false;

function ensureGlobalPrivacyHook(): void {
  if (globalHookRegistered) return;
  const api = wx as unknown as {
    onNeedPrivacyAuthorization?: (cb: (resolve: PrivacyResolve) => void) => void;
  };
  if (typeof api.onNeedPrivacyAuthorization !== 'function') return;
  globalHookRegistered = true;
  api.onNeedPrivacyAuthorization(resolve => {
    const target = mountedPopups[mountedPopups.length - 1];
    if (!target) {
      resolve({ event: 'disagree' });
      return;
    }
    target._resolvePrivacy = resolve;
    target.setData({ visible: true });
  });
}

Component({
  data: {
    visible: false,
    contractName: '《小程序隐私保护指引》',
  },
  lifetimes: {
    attached() {
      const self = this as unknown as PrivacyPopupInstance;
      mountedPopups.push(self);
      ensureGlobalPrivacyHook();

      const api = wx as unknown as {
        getPrivacySetting?: (opts: { success: (res: { privacyContractName?: string }) => void }) => void;
      };
      if (typeof api.getPrivacySetting === 'function') {
        api.getPrivacySetting({
          success: res => {
            if (!mountedPopups.includes(self)) return;
            if (res.privacyContractName) {
              this.setData({ contractName: res.privacyContractName });
            }
          },
        });
      }
    },
    detached() {
      const self = this as unknown as PrivacyPopupInstance;
      const idx = mountedPopups.lastIndexOf(self);
      if (idx >= 0) mountedPopups.splice(idx, 1);
      if (self._resolvePrivacy) {
        const pending = self._resolvePrivacy;
        self._resolvePrivacy = undefined;
        const fallback = mountedPopups[mountedPopups.length - 1];
        if (fallback) {
          fallback._resolvePrivacy = pending;
          fallback.setData({ visible: true });
        } else {
          pending({ event: 'disagree' });
        }
      }
    },
  },
  methods: {
    onOpenContract() {
      const api = wx as unknown as { openPrivacyContract?: (opts?: { fail?: () => void }) => void };
      api.openPrivacyContract?.({
        fail: () => wx.showToast({ title: '暂时打不开隐私协议', icon: 'none' }),
      });
    },
    onAgree() {
      this.setData({ visible: false });
      const self = this as unknown as PrivacyPopupInstance;
      self._resolvePrivacy?.({ buttonId: 'privacy-agree-btn', event: 'agree' });
      self._resolvePrivacy = undefined;
    },
    onDisagree() {
      this.setData({ visible: false });
      const self = this as unknown as PrivacyPopupInstance;
      self._resolvePrivacy?.({ event: 'disagree' });
      self._resolvePrivacy = undefined;
    },
  },
});
