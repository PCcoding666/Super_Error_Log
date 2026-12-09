type PrivacyResolve = (res: { buttonId?: string; event: 'agree' | 'disagree' }) => void;

Component({
  data: {
    visible: false,
    contractName: '《小程序隐私保护指引》',
  },
  lifetimes: {
    attached() {
      const api = wx as unknown as {
        onNeedPrivacyAuthorization?: (cb: (resolve: PrivacyResolve) => void) => void;
        getPrivacySetting?: (opts: { success: (res: { privacyContractName?: string }) => void }) => void;
      };
      if (typeof api.getPrivacySetting === 'function') {
        api.getPrivacySetting({
          success: res => {
            if (res.privacyContractName) {
              this.setData({ contractName: res.privacyContractName });
            }
          },
        });
      }
      if (typeof api.onNeedPrivacyAuthorization === 'function') {
        api.onNeedPrivacyAuthorization(resolve => {
          (this as unknown as { _resolvePrivacy?: PrivacyResolve })._resolvePrivacy = resolve;
          this.setData({ visible: true });
        });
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
      const self = this as unknown as { _resolvePrivacy?: PrivacyResolve };
      self._resolvePrivacy?.({ buttonId: 'privacy-agree-btn', event: 'agree' });
      self._resolvePrivacy = undefined;
    },
    onDisagree() {
      this.setData({ visible: false });
      const self = this as unknown as { _resolvePrivacy?: PrivacyResolve };
      self._resolvePrivacy?.({ event: 'disagree' });
      self._resolvePrivacy = undefined;
    },
  },
});
